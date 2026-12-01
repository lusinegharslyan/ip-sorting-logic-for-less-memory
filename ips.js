#!/usr/bin/env node
// =============================================================================
//  ips.js — generate IPv4 addresses and write them to a file, one per line
// =============================================================================
//
//  HOW TO RUN
//  ----------
//    node ips.js                            -> all IPs, shuffled, saved to ips.txt
//    node ips.js shuffled [file] [limit]    -> all IPs exactly once, random order (default)
//    node ips.js all      [file] [limit]    -> all IPs in order: 0.0.0.0 ... 255.255.255.255
//    node ips.js random   [file] <count>    -> <count> random IPs (repeats possible)
//
//  [limit] is optional. It stops early, which is handy for testing:
//    node ips.js shuffled test.txt 1000     -> only 1,000 shuffled IPs
//
//  WARNING: without a limit, "shuffled" and "all" write 4,294,967,296 lines.
//  That is about 60 GB of text and takes roughly 20–30 minutes.
//
//  THE KEY IDEA
//  ------------
//  An IPv4 address is really just ONE number between 0 and 4,294,967,295
//  (that is 2^32 - 1, the biggest number that fits in 32 bits).
//  The familiar "192.168.1.1" form is only a human-friendly way of writing it:
//  the 32 bits are cut into four 8-bit pieces, and each piece (0–255) is
//  written in decimal with dots between them.
//
//      192      .  168      .  1        .  1
//      11000000    10101000    00000001    00000001   <- the same 32 bits
//
//  So "generate all IPs" just means "count from 0 to 4,294,967,295 and
//  convert each number into dotted form". That's what this program does.
// =============================================================================


// -----------------------------------------------------------------------------
// 1. Imports (built into Node.js, nothing to install)
// -----------------------------------------------------------------------------

// "fs" (file system) lets us create and write files.
const fs = require('fs');

// "crypto" gives us good-quality random numbers.
// (Math.random() would also work, but crypto is more random.)
const crypto = require('crypto');


// -----------------------------------------------------------------------------
// 2. Constants
// -----------------------------------------------------------------------------

// Total number of IPv4 addresses: 2 to the power of 32 = 4,294,967,296.
const TOTAL = 2 ** 32;

// Instead of writing to the disk once per line (4 billion tiny writes = slow),
// we collect lines in memory and write 100,000 of them at a time (fast).
const BATCH = 100_000;   // the "_" is just a digit separator for readability


// -----------------------------------------------------------------------------
// 3. Read the command-line arguments
// -----------------------------------------------------------------------------

// process.argv holds everything typed in the terminal, e.g. for
//   node ips.js shuffled out.txt 1000
// process.argv is ['node', 'ips.js', 'shuffled', 'out.txt', '1000'].
// .slice(2) drops the first two, leaving ['shuffled', 'out.txt', '1000'].
//
// The "= 'shuffled'" and "= 'ips.txt'" parts are default values used when
// the user doesn't type anything for that position.
const [mode = 'shuffled', file = 'ips.txt', limitArg] = process.argv.slice(2);


// -----------------------------------------------------------------------------
// 4. Convert a number into "a.b.c.d"
// -----------------------------------------------------------------------------
//
// Example: n = 3232235777  (binary 11000000 10101000 00000001 00000001)
//
//   n >>> 24          shift right 24 bits -> keeps only the top 8 bits -> 192
//   (n >>> 16) & 255  shift right 16 bits, then "& 255" keeps the low 8 bits -> 168
//   (n >>> 8)  & 255  shift right 8 bits, keep low 8 bits -> 1
//   n & 255           keep the lowest 8 bits -> 1
//
// Result: "192.168.1.1"
//
// ">>>" is the "unsigned right shift". We use it (not ">>") because in
// JavaScript, ">>" treats big 32-bit numbers as negative and would give
// wrong results for addresses above 127.255.255.255.
// "& 255" means "bitwise AND with 11111111" — it keeps only the last 8 bits.
function toIp(n) {
  return `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}


// -----------------------------------------------------------------------------
// 5. The shuffle trick: a "mixing" function
// -----------------------------------------------------------------------------
//
// THE PROBLEM: the normal way to shuffle is to put all items in an array and
// swap them around. But 4.3 billion numbers × 4 bytes = ~17 GB of RAM.
// Most computers can't do that.
//
// THE TRICK: we use a function that scrambles a number's bits in a way that
// is REVERSIBLE. "Reversible" means no two different inputs ever give the
// same output. So if we feed in 0, 1, 2, 3, ... 4,294,967,295 (every number
// once), we get every number back out exactly once — just in a scrambled,
// random-looking order. No big array needed!
//
// Why each step is reversible:
//   x ^= x >>> 16      XOR the number with a shifted copy of itself.
//                      This can be undone, so no information is lost.
//   Math.imul(x, K)    Multiply by an ODD number K, keeping only 32 bits.
//                      Multiplying by an odd number can always be undone too.
//
// Repeating these steps mixes the bits very well. (These exact constants come
// from "MurmurHash3", a well-known hashing algorithm.)
//
// The "seed" is a random number chosen once per run. XOR-ing with it at the
// start means each run produces a DIFFERENT shuffled order.
//
// ">>> 0" after each step forces the result back to an unsigned 32-bit number
// (JavaScript numbers are normally 64-bit floats, so we keep them in range).
function mix(x, seed) {
  x = (x ^ seed) >>> 0;                         // apply this run's random seed
  x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b) >>> 0;  // mix round 1
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35) >>> 0;  // mix round 2
  x ^= x >>> 16;                                // final mix
  return x >>> 0;
}


// -----------------------------------------------------------------------------
// 6. Choose behaviour based on the mode
// -----------------------------------------------------------------------------
//
// For every mode we set two things:
//   next(i)  -> a function: given the line number i, which address to write
//   count    -> how many lines to write in total

let next;
let count;

// If the user gave a limit, use it (but never more than TOTAL).
// Number('1000') turns the text "1000" into the number 1000.
const limit = limitArg ? Math.min(Number(limitArg), TOTAL) : TOTAL;

if (mode === 'shuffled') {
  // Pick a random seed so every run gives a different order.
  const seed = crypto.randomInt(0, 2 ** 31) * 2 >>> 0;
  next = (i) => mix(i, seed);   // line i gets the scrambled version of i
  count = limit;

} else if (mode === 'all') {
  next = (i) => i;              // line i is simply address number i (in order)
  count = limit;

} else if (mode === 'random') {
  // Pure random picks. Each line is independent, so the same address
  // CAN appear twice (unlike "shuffled", which never repeats).
  if (!limitArg) {
    console.error('random mode needs a count, e.g.: node ips.js random ips.txt 1000');
    process.exit(1);            // exit code 1 = "something went wrong"
  }
  next = () => crypto.randomInt(0, TOTAL);   // random number 0 .. 2^32-1
  count = Number(limitArg);

} else {
  console.error(`Unknown mode "${mode}". Use shuffled, all or random.`);
  process.exit(1);
}


// -----------------------------------------------------------------------------
// 7. The main loop: generate the lines and write them to the file
// -----------------------------------------------------------------------------
//
// It's an "async" function because writing to disk takes time, and we
// sometimes need to "await" (pause) until the disk catches up.
async function main() {
  // A write stream lets us send data to a file piece by piece,
  // instead of building one giant 60 GB string in memory first.
  const out = fs.createWriteStream(file);

  const started = Date.now();   // remember the start time to report duration
  const lines = [];             // the current batch of lines

  for (let i = 0; i < count; i++) {
    // Work out which address goes on line i and add it to the batch.
    lines.push(toIp(next(i)));

    // When the batch is full (or this is the very last line), write it out.
    if (lines.length === BATCH || i === count - 1) {
      // Join the batch into one string: "1.2.3.4\n5.6.7.8\n..."
      const chunk = lines.join('\n') + '\n';

      // out.write() returns false when Node's internal buffer is full,
      // meaning we're producing data faster than the disk can save it.
      // In that case we wait for the 'drain' event ("buffer is empty again")
      // before continuing. This is called BACKPRESSURE — without it, memory
      // would keep growing until the program crashed.
      if (!out.write(chunk)) {
        await new Promise((resolve) => out.once('drain', resolve));
      }

      // Empty the batch array so we can fill it again.
      lines.length = 0;

      // Print progress roughly every 10 million lines.
      // "\r" moves the cursor back to the start of the line, so the progress
      // text overwrites itself instead of printing hundreds of lines.
      if ((i + 1) % 10_000_000 < BATCH) {
        const pct = (((i + 1) / count) * 100).toFixed(2);
        process.stdout.write(
          `\r${(i + 1).toLocaleString()} / ${count.toLocaleString()} (${pct}%)`
        );
      }
    }
  }

  // Tell the stream we're done, then wait until everything is saved to disk.
  out.end();
  await new Promise((resolve) => out.on('finish', resolve));

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\nWrote ${count.toLocaleString()} addresses to ${file} in ${secs}s`);
}


// -----------------------------------------------------------------------------
// 8. Start the program
// -----------------------------------------------------------------------------
// main() returns a Promise. ".catch" prints any error (for example
// "disk full") instead of failing silently.
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
