# License

Cirrus, Community Cloud's operator — everything under `operators/cirrus/` — is free software licensed under the
**GNU Affero General Public License, version 3 or later**
(AGPL-3.0-or-later).

Copyright (C) 2026 Code Incarnate Technologies, LLC.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but
WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public
License along with this program. If not, see
<https://www.gnu.org/licenses/>.

## The file

The full text is in [`COPYING`](./COPYING), the name the FSF asks for.

## Why Affero

Cirrus works hand in hand with Meteorologist, so the two are under the
same licence. Cirrus runs inside a cluster on behalf of the people
using it rather than as a program each of them runs, and where they
interact with a modified Cirrus over a network, the AGPL's network
clause (section 13) has its source offered to them as it would for
Meteorologist.

## What this covers, and what it doesn't

This applies to `operators/cirrus/` only. The rest of the
repository has its own terms: see [`../../LICENSE.md`](../../LICENSE.md).

## Third-party files

One file here is not ours and keeps its own licence.

`src/hook_path/words.txt` is made from the
[EFF Large Wordlist for Passphrases](https://www.eff.org/files/2016/07/18/eff_large_wordlist.txt)
(`eff_large_wordlist.txt`), by the Electronic Frontier Foundation,
which is licensed under the **Creative Commons Attribution 3.0 United
States** licence ([CC BY 3.0 US](https://creativecommons.org/licenses/by/3.0/us/)).
It was changed: the dice number before each word was dropped, and so
were the four words with a hyphen in them (`drop-down`, `felt-tip`,
`t-shirt` and `yo-yo`), leaving 7,772 words in the EFF's order. Cirrus
makes webhook addresses from them; `src/hook_path/mod.rs` says how,
and carries the same attribution.
