// Fork file (FORK.md «Tests under load», PLG-219). Upstream has no vitest config; vitest's defaults stay, but the
// time limits of a test and a hook: 5 s is too little on the owner's PC under load (load 26–45 on 24 cores, other
// agents' builds and emulators). There the tests with a real SQLite store on ZFS and real git repositories run
// 10–25 times slower than on an idle machine — «deletes at most 200 a call» (405 commits) ~0.4 s idle, 2.2 s and
// more under load, relay-flow PLG-154 ~0.1 s idle, over 5 s under load. 30 s keeps a test that really hangs a
// failure and lets an honestly slow one finish.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
