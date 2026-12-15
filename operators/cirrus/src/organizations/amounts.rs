//! @file
//! Kubernetes quantities as whole numbers, to be added and compared.
//!
//! Sharing one limit between namespaces means taking what each uses
//! from a total and writing back what's left. That has to come out
//! exactly: as floating point, a few odd sizes added up leave a quota a
//! byte short of what its own namespace already has. So an amount is a
//! whole number of thousandths, the finest Kubernetes counts CPU in,
//! for bytes and cards alike.
//!
//! Every form a quantity can take is read, not only the ones people
//! write. What a namespace uses comes back from the API server in
//! whichever form its pods asked in, and one that couldn't be read
//! would be one that isn't counted.

/// A whole number of thousandths.
pub type Amount = i128;

const ONE: Amount = 1000;

// Past this many digits or powers of ten nothing is a real size, and
// the sums below might not fit
const MAX_DIGITS: usize = 24;
const MAX_POWER: u32 = 24;

const BINARY: [(&str, u32); 6] = [("Ki", 10), ("Mi", 20), ("Gi", 30), ("Ti", 40), ("Pi", 50), ("Ei", 60)];
const DECIMAL: [(&str, u32); 6] = [("k", 3), ("M", 6), ("G", 9), ("T", 12), ("P", 15), ("E", 18)];

/// A quantity as an amount, rounded up to a thousandth as Kubernetes
/// does, or nothing when it isn't one or is below zero.
pub fn parse(quantity: &str) -> Option<Amount> {
    let quantity = quantity.trim();
    let quantity = quantity.strip_prefix('+').unwrap_or(quantity);
    let split = quantity
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(quantity.len());
    let (number, suffix) = quantity.split_at(split);
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    if fraction.contains('.') || whole.len() + fraction.len() > MAX_DIGITS {
        return None;
    }
    let digits: i128 = format!("{whole}{fraction}").parse().ok()?;

    let (up, down) = scale(suffix)?;
    let up = up.checked_mul(ONE)?;
    let down = down.checked_mul(10i128.pow(fraction.len() as u32))?;
    let scaled = digits.checked_mul(up)?;
    Some(scaled / down + i128::from(scaled % down != 0))
}

/// What a suffix multiplies by and divides by.
fn scale(suffix: &str) -> Option<(i128, i128)> {
    match suffix {
        "" => return Some((1, 1)),
        "m" => return Some((1, 1000)),
        "u" => return Some((1, 1_000_000)),
        "n" => return Some((1, 1_000_000_000)),
        _ => {}
    }
    if let Some((_, power)) = BINARY.iter().find(|(name, _)| *name == suffix) {
        return Some((1 << power, 1));
    }
    if let Some((_, power)) = DECIMAL.iter().find(|(name, _)| *name == suffix) {
        return Some((10i128.pow(*power), 1));
    }
    // "1e3": E alone is the suffix above, and with digits an exponent
    let power: i32 = suffix.strip_prefix(['e', 'E'])?.parse().ok()?;
    if power.unsigned_abs() > MAX_POWER {
        return None;
    }
    let ten = 10i128.pow(power.unsigned_abs());
    Some(if power < 0 { (1, ten) } else { (ten, 1) })
}

/// An amount as a quantity, the way Kubernetes would write it: in the
/// largest binary unit that's exact, or thousandths for part of one.
pub fn format(amount: Amount) -> String {
    if amount % ONE != 0 {
        return format!("{amount}m");
    }
    let whole = amount / ONE;
    BINARY
        .iter()
        .rev()
        .find(|(_, power)| whole != 0 && whole % (1 << power) == 0)
        .map(|(name, power)| format!("{}{name}", whole >> power))
        .unwrap_or_else(|| whole.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_form_kubernetes_writes() {
        assert_eq!(parse("4"), Some(4000));
        assert_eq!(parse("500m"), Some(500));
        assert_eq!(parse("0.5"), Some(500));
        assert_eq!(parse(".5"), Some(500));
        assert_eq!(parse("1.5Gi"), Some(1536 * 1024 * 1024 * 1000));
        assert_eq!(parse("1k"), Some(1_000_000));
        assert_eq!(parse("1e3"), Some(1_000_000));
        assert_eq!(parse("1E3"), Some(1_000_000));
        assert_eq!(parse("1E"), Some(10i128.pow(21)));
        assert_eq!(parse("5e-1"), Some(500));
        assert_eq!(parse("2Ei"), Some((2i128 << 60) * 1000));
        assert_eq!(parse("0"), Some(0));
        // Smaller than is counted, so it's the smallest that is
        assert_eq!(parse("1n"), Some(1));
        assert_eq!(parse("1500u"), Some(2));
    }

    #[test]
    fn refuses_what_is_not_an_amount() {
        for wrong in ["", "-1", "Gi", "four", "1.2.3", "1Xi", "1e99", "1 Gi", "."] {
            assert_eq!(parse(wrong), None, "{wrong}");
        }
        assert_eq!(parse(&"9".repeat(40)), None);
    }

    #[test]
    fn writes_them_back_the_short_way() {
        for quantity in ["4", "500m", "8Gi", "512Mi", "1536Mi", "0", "50Gi", "1001"] {
            assert_eq!(format(parse(quantity).unwrap()), quantity);
        }
        assert_eq!(format(parse("1024Mi").unwrap()), "1Gi");
    }
}
