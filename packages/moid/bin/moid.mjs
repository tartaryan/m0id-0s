#!/usr/bin/env node
// npm bin for moid: `moid install` == `node moid.mjs install`. npm runs this file through a .bin link, so the
// command works the same on Linux, macOS and Windows no matter what process.argv[1] points at.
import { main } from '../moid.mjs';

main().then(
  (code) => {
    if (code) process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`moid: ${e.message}\n`);
    process.exitCode = 1;
  },
);
