//! @file
//! The part of a webhook's address nobody can guess: five random words.
//!
//! A hook's address used to name its namespace and application, so
//! anyone could work out where a given application's hook was and try
//! it. Now the address is `/hooks/<path>`, and the path is all that
//! says whose hook it is. It's made once, kept in the Secret that holds
//! the hook's token, and put on that Secret as a label so a request can
//! be matched to it (see ../webhook.rs).
//!
//! Words rather than a run of random characters because the address is
//! something people read: in a forge's webhook settings, in
//! `status.webhook.url`, and aloud when two of them are working out
//! which hook is which. Five words from the 7,772 in ./words.txt is
//! 64.62 bits (5 × log2 7772). That isn't what keeps a hook safe, the
//! token or signature checked after it is; it's that finding a hook by
//! trying addresses can't be done.
//!
//! The words are joined by dashes, which a label's value allows and a
//! URL doesn't escape. So no word may have a dash in it, or a path
//! couldn't be split back into its words to check them. The list the
//! words come from has four that do (`drop-down`, `felt-tip`, `t-shirt`
//! and `yo-yo`), and they're left out: 7,772 of its 7,776 words are
//! used, which costs four thousandths of a bit over five words (64.620
//! rather than 64.624).
//!
//! ## Where the words come from
//!
//! ./words.txt is not ours. It's made from the "EFF Large Wordlist for
//! Passphrases" (`eff_large_wordlist.txt`), by the Electronic Frontier
//! Foundation, published at
//! <https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt> and
//! licensed under the Creative Commons Attribution 3.0 United States
//! licence (CC BY 3.0 US),
//! <https://creativecommons.org/licenses/by/3.0/us/>. It was changed:
//! the dice number and tab before each word were dropped, and the four
//! words with a hyphen were left out. The rest are as published, one
//! to a line, in the EFF's order. ../../LICENSE.md lists it too.
//!
//! The EFF's list was chosen because it was made for exactly this,
//! random words a person has to read and type: no word is a prefix of
//! another, none are easily confused, and the rude and the obscure
//! were taken out.

use std::sync::LazyLock;

use k8s_openapi::api::core::v1::Secret;
use rand::rngs::OsRng;
use rand::{Rng, TryRngCore};

// Five words of 12.92 bits each: 64.62 bits, far past what anyone
// could try, and still short enough to read out
pub const WORDS: usize = 5;

// A dash can't be in a word, is allowed in a label's value, and needs
// no escaping in a URL
const SEPARATOR: char = '-';

// Where a hook's Secret keeps its path, beside the token or secret
pub const KEY: &str = "path";

// The same path as a label, since a label is what the API server can
// find a Secret by without being told its namespace
pub const LABEL: &str = "cirrus.community-cloud.technology/webhook-path";

// The words, in the EFF's order, which is alphabetical; the tests hold
// the file to that, since checking a word is a binary search.
//
// eff_large_wordlist.txt as downloaded from eff.org on 2026-12-26 had
// the SHA-256
// addd35536511597a02fa0a9ff1e5284677b8883b83e986e43f15a3db996b903e.
// Taking the second column of that file and dropping the lines with a
// hyphen gives words.txt, byte for byte; the tests hold words.txt to
// its own hash.
static LIST: LazyLock<Vec<&'static str>> = LazyLock::new(|| include_str!("words.txt").lines().collect());

/// A new path: WORDS words, each picked with the operating system's
/// random number generator, joined by dashes.
///
/// The generator is the system's own (`getrandom`, through rand's
/// `OsRng`), asked directly rather than through a generator seeded
/// from it. Each word is picked uniformly: rand's `random_range`
/// throws away the numbers that would favour some words, which matters
/// because the list's length isn't a power of two.
///
/// @returns
pub fn generate() -> String {
    let list = &*LIST;
    // A system that can't give random numbers can't run Cirrus: its
    // TLS and every password it makes need them too
    let mut system = OsRng.unwrap_err();
    let words: Vec<&str> = (0..WORDS).map(|_| list[system.random_range(0..list.len())]).collect();
    words.join(&SEPARATOR.to_string())
}

/// Whether `path` is shaped like one `generate` makes: exactly WORDS
/// words from the list, with a dash between each. Anything else was
/// never a hook's address, and can be turned away without looking
/// anything up.
///
/// @param path
/// @returns
pub fn well_formed(path: &str) -> bool {
    let list = &*LIST;
    let mut words = 0;
    for word in path.split(SEPARATOR) {
        if list.binary_search(&word).is_err() {
            return false;
        }
        words += 1;
    }
    words == WORDS
}

/// The path a hook's Secret gives, when it has one in both places, the
/// two agree, and it's well formed. Anything less is a Secret that
/// still needs its path made (or mended), and one no request is
/// matched to.
///
/// @param secret
/// @returns
pub fn of(secret: &Secret) -> Option<String> {
    let kept = secret
        .data
        .as_ref()
        .and_then(|data| data.get(KEY))
        .and_then(|value| std::str::from_utf8(&value.0).ok())?;
    let label = secret.metadata.labels.as_ref().and_then(|labels| labels.get(LABEL))?;
    (kept == label && well_formed(kept)).then(|| kept.to_string())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::collections::BTreeSet;

    use k8s_openapi::ByteString;
    use kube::api::ObjectMeta;
    use sha2::{Digest, Sha256};

    use super::*;

    // Of words.txt as it was derived from the EFF's file (see LIST), so
    // a change to it doesn't go unnoticed
    const WORDS_SHA256: &str = "18586c092f641ecd1a471dd6ab35618ab69f0aa7483486424f7caf0996d06259";

    // A label's value holds no more than this
    const LABEL_VALUE_LIMIT: usize = 63;

    #[test]
    fn the_list_is_the_one_derived_from_the_eff_s() {
        let digest = Sha256::digest(include_bytes!("words.txt"));
        let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(hex, WORDS_SHA256);
        assert_eq!(LIST.first(), Some(&"abacus"));
        assert_eq!(LIST.last(), Some(&"zoom"));
    }

    #[test]
    fn the_list_is_what_picking_and_checking_assume() {
        // The EFF's 7,776, less the four with a hyphen
        assert_eq!(LIST.len(), 7772);
        assert_eq!(LIST.iter().collect::<BTreeSet<_>>().len(), LIST.len());
        // Sorted, for the binary search
        assert!(LIST.windows(2).all(|pair| pair[0] < pair[1]));
        // Lower-case letters and nothing else: no dash to confuse the
        // split, nothing a label's value or a URL's path would mind
        assert!(
            LIST.iter()
                .all(|word| !word.is_empty() && word.bytes().all(|byte| byte.is_ascii_lowercase()))
        );
        for hyphenated in ["drop-down", "felt-tip", "t-shirt", "yo-yo"] {
            assert!(!LIST.contains(&hyphenated));
        }
    }

    #[test]
    fn the_longest_path_fits_a_label() {
        let longest = LIST.iter().map(|word| word.len()).max().unwrap();
        assert_eq!(longest, 9);
        assert!(WORDS * longest + (WORDS - 1) <= LABEL_VALUE_LIMIT);
    }

    #[test]
    fn makes_five_words_from_the_list() {
        for _ in 0..200 {
            let path = generate();
            assert!(well_formed(&path), "{path}");
            assert_eq!(path.split('-').count(), WORDS);
            assert!(path.len() <= LABEL_VALUE_LIMIT);
        }
    }

    #[test]
    fn paths_differ() {
        // Two alike would be a one in 2^64 chance each time; twenty
        // alike means the generator is broken
        let made: BTreeSet<String> = (0..20).map(|_| generate()).collect();
        assert_eq!(made.len(), 20);
    }

    #[test]
    fn only_five_listed_words_are_well_formed() {
        assert!(well_formed("velvet-lantern-harbor-pebble-walnut"));
        assert!(well_formed("zoom-zoom-zoom-zoom-zoom"));
        for path in [
            "",
            "velvet",
            "velvet-lantern-harbor-pebble",
            "velvet-lantern-harbor-pebble-walnut-zoom",
            "velvet-lantern-harbor-pebble-",
            "-velvet-lantern-harbor-pebble",
            "velvet--lantern-harbor-pebble",
            "velvet-lantern-harbor-pebble-walnuts",
            "Velvet-lantern-harbor-pebble-walnut",
            "velvet-lantern-harbor-pebble-walnut/",
            "velvet lantern harbor pebble walnut",
            "velvet-lantern-harbor-pebble-walnut%20",
            // In the EFF's list, and left out of ours: with it, this
            // would be five words or six
            "velvet-lantern-harbor-yo-yo",
            "velvet-lantern-harbor-pebble-yo-yo",
            "gitlab/namespace-example/shop",
        ] {
            assert!(!well_formed(path), "{path:?}");
        }
    }

    #[test]
    fn a_secret_s_path_has_to_be_in_both_places_and_agree() {
        let secret = |kept: Option<&str>, label: Option<&str>| Secret {
            metadata: ObjectMeta {
                labels: label.map(|label| BTreeMap::from([(LABEL.to_string(), label.to_string())])),
                ..Default::default()
            },
            data: kept.map(|kept| BTreeMap::from([(KEY.to_string(), ByteString(kept.as_bytes().to_vec()))])),
            ..Default::default()
        };
        let path = "velvet-lantern-harbor-pebble-walnut";
        assert_eq!(of(&secret(Some(path), Some(path))).as_deref(), Some(path));
        assert_eq!(of(&secret(Some(path), None)), None);
        assert_eq!(of(&secret(None, Some(path))), None);
        assert_eq!(of(&secret(Some(path), Some("zoom-zoom-zoom-zoom-zoom"))), None);
        assert_eq!(of(&secret(Some("not-a-path"), Some("not-a-path"))), None);
    }
}
