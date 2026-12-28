// Fork: order of a turn and the agent's comments (PLG-109, FORK.md «Turn marks»).
//
// Upstream judges "did the agent report during its turn" and "has it reported since the last
// stopped-without-reporting" by comparing ISO `created_at` with millisecond precision. A comment
// made in the same millisecond as the turn start (or the stop notice) is then on both sides at
// once: a report written just before the next turn counted as a report inside it, so a quiet
// turn after "Back on it" was never reported (upstream test «reports a quiet worker once until it
// reports again» failed on a fast machine).
//
// Comment ids are ULIDs from the store's monotonic generator, so they are strictly ordered within
// the process. A turn mark is a ULID taken from the same generator when the turn starts; a comment
// is "since" a mark when its id is not below it. A mark stored as an ISO time (rows written before
// this change, or the dispatch time of a delegated agent) becomes the lowest ULID of its
// millisecond, which keeps the old `created_at >= since` meaning for it.

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isUlidMark(mark: string): boolean {
  return ULID_PATTERN.test(mark);
}

// The lowest ULID of the millisecond of an ISO time.
export function ulidFloorOf(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) throw new Error(`Invalid turn mark: ${iso}`);
  let value = BigInt(ms);
  let time = "";
  for (let index = 0; index < 10; index += 1) {
    time = ULID_ALPHABET[Number(value & 31n)] + time;
    value >>= 5n;
  }
  return `${time}${"0".repeat(16)}`;
}

// A comment id compared with `id >= markLowerBound(mark)` is a comment made after the mark.
export function markLowerBound(mark: string): string {
  return isUlidMark(mark) ? mark : ulidFloorOf(mark);
}
