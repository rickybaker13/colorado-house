# Agent receipt

A signed record of one deal between a person (or their AI agent) and a business.
This folder has no imports from the rest of the site, so it can be published on
its own later.

## An entry

| Field | Meaning |
| --- | --- |
| `version` | `agent-receipt/1` |
| `receipt_id`, `seq` | Which receipt, and the entry's place in it (from 1) |
| `type` | `offer`, `request`, `traveler_approval`, `decision`, `payment`, `change`, `cancellation` or `outcome` |
| `at` | When it was recorded (UTC) |
| `actor` | Who did it: `house_owner`, `house_agent`, `house_system`, `traveler` or `traveler_agent` |
| `proof` | How well it was checked: `claimed`, `confirmed` or `signed` |
| `body` | What happened |
| `prev_hash` | The hash of the entry before it |
| `key_id` | Which house key signed it |
| `hash` | SHA-256 of the canonical JSON (RFC 8785) of every field above |
| `signature` | Ed25519 signature of `agent-receipt/1`, a newline, and `hash` |

The house signs every entry. That shows the entry was recorded and hasn't
changed. It doesn't make the statement true: an agent's request stays `claimed`.

## What a check can and can't show

- Changed, reordered or missing entries in the middle are caught.
- Entries cut off the **end** can't be seen from one copy alone. Compare
  `lastHash` with the other side's copy.
- The house could rewrite its own copy from scratch. The other side's copy is
  what protects against that, so both sides should keep one.
