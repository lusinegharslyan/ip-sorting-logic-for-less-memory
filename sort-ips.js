#!/usr/bin/env node
// =============================================================================
//  sort-ips.js — sort a huge file of IPv4 addresses using very little RAM
// =============================================================================
//
//  HOW TO RUN
//  ----------
//    node sort-ips.js                               -> reads ips.txt, writes ips-sorted.txt
//    node sort-ips.js input.txt output.txt          -> choose the files yourself
//    node sort-ips.js input.txt output.txt D:\tmp   -> also choose where temp files go
//
//  THE PROBLEM
//  -----------
//  The input can be 60 GB (4.3 billion lines). We have only ~200 MB of RAM.
//  So we can NEVER load the whole file into memory and call .sort() on it.
//  We must sort it in pieces, using the disk as extra storage.
//  (This is called "external sorting".)
//
//  THE PLAN (2 passes over the data)
//  ---------------------------------
//  Remember from ips.js: an IP is just a number from 0 to 4,294,967,295.
//  The first octet (the "192" in 192.168.1.1) is the top 8 bits of that number.
//
//  PASS 1 — SPLIT INTO 256 BUCKETS
//    Read the big text file line by line. Look at each IP's first octet
//    (0–255) and append the IP to the matching bucket file:
//        bucket-000.bin  gets every IP that starts with 0.
//        bucket-001.bin  gets every IP that starts with 1.
//        ...
//        bucket-255.bin  gets every IP that starts with 255.
//    After this, every IP in bucket 7 is smaller than every IP in bucket 8.
//    So if we sort each bucket on its own and write them out in order
//    0, 1, 2 ... 255, the whole result is sorted.
//
//    Bucket files are BINARY: each IP is stored as 4 raw bytes instead of
//    up to 16 characters of text. That makes them ~3.5× smaller and much
//    faster to read back (no text parsing needed).
//
//  PASS 2 — SORT EACH BUCKET WITH "COUNTING SORT"
//    Inside one bucket, the first octet is the same for every IP, so only
//    the remaining 24 bits differ. 24 bits = 16,777,216 possible values.
//
//    Instead of comparing and swapping IPs, we just COUNT them:
//    make an array with one counter per possible value (16,777,216 counters),
//    read the bucket, and for each IP do counts[value]++.
//    Then walk through the array from 0 to the end: if counts[v] is 3,
//    write that IP 3 times. Walking in order means the output is sorted!
//
//    Memory: 16,777,216 counters × 4 bytes = 64 MB. ALWAYS 64 MB,
//    no matter how many IPs the bucket has, and duplicates work fine.
//
//  TOTAL RAM USED: about 64 MB (counters) + 16 MB (bucket buffers) + small
//  read/write buffers + Node.js itself ≈ 130 MB. Under 200 MB.
//
//  DISK SPACE NEEDED (for the full 4.3 billion IPs):
//    input ~60 GB  +  temporary buckets ~17 GB  +  output ~60 GB
//    The temporary buckets are deleted as soon as each one is used.
// =============================================================================


const fs = require('fs');
const path = require('path');


// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------

// process.argv.slice(2) = what the user typed after "node sort-ips.js".
// Default values are used when something isn't given.
const [
  inputFile = 'ips.txt',
  outputFile = 'ips-sorted.txt',
  tempDir = path.join(path.dirname(path.resolve(outputFile)), 'ip-buckets-tmp'),
] = process.argv.slice(2);

const BUCKETS = 256;                 // one bucket per possible first octet
const READ_SIZE = 1024 * 1024;       // read files 1 MB at a time
const BUCKET_BUF_SIZE = 64 * 1024;   // each bucket collects 64 KB before writing to disk
                                     // 256 buckets × 64 KB = 16 MB of RAM
const LOW_VALUES = 1 << 24;          // 2^24 = 16,777,216 possible "last 3 octets"


// Print a status line that overwrites itself ("\r" = back to start of line),
// and show how much RAM the program is really using (RSS = resident memory).
function status(text) {
  const ramMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(0);
  process.stdout.write(`\r${text}  | RAM: ${ramMB} MB        `);
}


// =============================================================================
//  PASS 1 — read the text file and split IPs into 256 binary bucket files
// =============================================================================
function pass1() {
  // Make the temp folder (recursive: true = don't fail if it already exists).
  fs.mkdirSync(tempDir, { recursive: true });

  // For each bucket: an open file + a 64 KB memory buffer + how full it is.
  const fds = [];          // file descriptors (handles to open files)
  const bufs = [];         // the memory buffers
  const fill = new Array(BUCKETS).fill(0);   // bytes used in each buffer

  for (let b = 0; b < BUCKETS; b++) {
    // padStart(3, '0') turns 7 into "007" so the files sort nicely by name.
    const name = path.join(tempDir, `bucket-${String(b).padStart(3, '0')}.bin`);
    fds.push(fs.openSync(name, 'w'));        // 'w' = create/overwrite for writing
    bufs.push(Buffer.alloc(BUCKET_BUF_SIZE));
  }

  // Put one IP (as a number) into its bucket.
  function addToBucket(ip) {
    const b = ip >>> 24;             // top 8 bits = first octet = bucket number
    bufs[b].writeUInt32LE(ip, fill[b]);   // store as 4 raw bytes
    fill[b] += 4;
    // Buffer full? Write it to the bucket file and start filling it again.
    if (fill[b] === BUCKET_BUF_SIZE) {
      fs.writeSync(fds[b], bufs[b], 0, fill[b]);
      fill[b] = 0;
    }
  }

  // ---- Read the input file in 1 MB chunks and parse the IPs by hand ----
  //
  // Why parse by hand instead of using readline + split('.')?
  // Creating 4.3 billion strings is slow and makes lots of garbage for the
  // garbage collector. Reading raw bytes and building the number directly
  // is several times faster and uses almost no memory.
  //
  // The file is made of bytes (character codes):
  //   '0'..'9' = 48..57     '.' = 46     '\n' = 10     '\r' = 13 (Windows line ending)
  //
  // While reading "192.168.1.1\n" we keep two running values:
  //   octet  — the number currently being read (e.g. 1, 19, 192)
  //   ip     — the IP built so far from finished octets
  // On '.'  : push the octet into ip  (ip = ip * 256 + octet)
  // On '\n' : push the last octet, the IP is complete -> addToBucket(ip)

  const inFd = fs.openSync(inputFile, 'r');
  const totalBytes = fs.fstatSync(inFd).size;
  const chunk = Buffer.alloc(READ_SIZE);

  let octet = 0;        // current octet being read
  let ip = 0;           // IP being built
  let hasDigits = false;// did we see any digit on this line? (skips empty lines)
  let count = 0;        // how many IPs we've read
  let bytesDone = 0;
  let bytesRead;

  // readSync returns how many bytes it actually read; 0 means end of file.
  while ((bytesRead = fs.readSync(inFd, chunk, 0, READ_SIZE, null)) > 0) {
    for (let i = 0; i < bytesRead; i++) {
      const c = chunk[i];

      if (c >= 48 && c <= 57) {            // a digit '0'..'9'
        octet = octet * 10 + (c - 48);     // e.g. 19 then '2' -> 192
        hasDigits = true;
      } else if (c === 46) {               // '.'
        ip = ip * 256 + octet;             // shift ip left 8 bits and add the octet
        octet = 0;
      } else if (c === 10) {               // '\n' = end of line
        if (hasDigits) {
          addToBucket(ip * 256 + octet);   // add the last octet -> full IP
          count++;
        }
        ip = 0; octet = 0; hasDigits = false;
      }
      // anything else (like '\r') is ignored
    }

    bytesDone += bytesRead;
    // Show progress about every 256 MB.
    if (bytesDone % (256 * READ_SIZE) < READ_SIZE) {
      const pct = ((bytesDone / totalBytes) * 100).toFixed(1);
      status(`Pass 1/2: splitting ${pct}%  (${count.toLocaleString()} IPs)`);
    }
  }

  // The last line might not end with '\n' — don't lose it.
  if (hasDigits) { addToBucket(ip * 256 + octet); count++; }

  fs.closeSync(inFd);

  // Write whatever is left in each bucket's buffer, then close the files.
  for (let b = 0; b < BUCKETS; b++) {
    if (fill[b] > 0) fs.writeSync(fds[b], bufs[b], 0, fill[b]);
    fs.closeSync(fds[b]);
  }

  status(`Pass 1/2: done, ${count.toLocaleString()} IPs split into ${BUCKETS} buckets`);
  console.log();
  return count;
}


// =============================================================================
//  PASS 2 — counting-sort each bucket and append it to the output file
// =============================================================================
function pass2(total) {
  // ONE counter array, reused for every bucket. Uint32Array = each counter
  // is a 32-bit number, so a single IP could appear up to 4 billion times.
  // 16,777,216 counters × 4 bytes = 64 MB.
  const counts = new Uint32Array(LOW_VALUES);

  // Pre-build the BYTES for every octet "0".."255", e.g. OCT[192] = [49, 57, 50]
  // (the character codes of '1', '9', '2'). We copy these bytes straight into
  // the output buffer, so we never create a JavaScript string for an IP.
  //
  // Why avoid strings? Making billions of temporary strings fills memory with
  // garbage faster than the garbage collector cleans it up — in testing that
  // pushed RAM above 200 MB. Writing raw bytes into ONE reusable buffer keeps
  // memory flat.
  const OCT = [];
  for (let n = 0; n < 256; n++) OCT.push(Buffer.from(String(n)));

  const DOT = 46, NEWLINE = 10;              // character codes for '.' and '\n'
  const outBuf = Buffer.alloc(READ_SIZE);    // 1 MB output buffer, reused forever
  let pos = 0;                               // how many bytes of outBuf are used

  // Copy one octet's bytes (e.g. "192") into the output buffer.
  function putOctet(n) {
    const bytes = OCT[n];
    for (let k = 0; k < bytes.length; k++) outBuf[pos++] = bytes[k];
  }

  // Send the output buffer to the file and start filling it from the beginning.
  function flush() {
    fs.writeSync(outFd, outBuf, 0, pos);
    pos = 0;
  }

  const outFd = fs.openSync(outputFile, 'w');
  const readBuf = Buffer.alloc(READ_SIZE);   // 1 MB = 262,144 IPs per read
  let written = 0;

  for (let b = 0; b < BUCKETS; b++) {
    const name = path.join(tempDir, `bucket-${String(b).padStart(3, '0')}.bin`);

    // ---- Step A: count every IP in this bucket ----
    counts.fill(0);                      // reset all counters to 0
    const fd = fs.openSync(name, 'r');
    let n;
    while ((n = fs.readSync(fd, readBuf, 0, READ_SIZE, null)) > 0) {
      // Each IP is 4 bytes. "& 0xFFFFFF" keeps the lowest 24 bits
      // (the last three octets) — that's the counter index.
      for (let off = 0; off < n; off += 4) {
        counts[readBuf.readUInt32LE(off) & 0xFFFFFF]++;
      }
    }
    fs.closeSync(fd);
    fs.unlinkSync(name);                 // bucket used -> delete it to free disk space

    // ---- Step B: walk the counters in order and write the IPs ----
    // v goes 0, 1, 2 ... 16,777,215, so the IPs come out in ascending order.
    for (let v = 0; v < LOW_VALUES; v++) {
      let c = counts[v];
      if (c === 0) continue;             // this IP never appeared — skip it

      while (c-- > 0) {                  // write it as many times as it appeared
        // The longest IP line is "255.255.255.255\n" = 16 bytes.
        // If there might not be room for one more line, flush first.
        if (pos > READ_SIZE - 16) flush();

        // Rebuild "b.x.y.z\n" from the bucket number b and the 24-bit value v:
        //   x = v >>> 16          (top 8 of the 24 bits)
        //   y = (v >>> 8) & 255   (middle 8 bits)
        //   z = v & 255           (lowest 8 bits)
        putOctet(b);          outBuf[pos++] = DOT;
        putOctet(v >>> 16);   outBuf[pos++] = DOT;
        putOctet((v >>> 8) & 255); outBuf[pos++] = DOT;
        putOctet(v & 255);    outBuf[pos++] = NEWLINE;
        written++;
      }
    }

    const pct = ((written / total) * 100).toFixed(1);
    status(`Pass 2/2: sorting bucket ${b + 1}/${BUCKETS}  (${pct}%)`);
  }

  if (pos > 0) flush();                  // write the last partly-filled buffer
  fs.closeSync(outFd);
  fs.rmdirSync(tempDir);                 // remove the (now empty) temp folder
  console.log();
  return written;
}


// =============================================================================
//  Run it
// =============================================================================
const started = Date.now();
console.log(`Input:  ${path.resolve(inputFile)}`);
console.log(`Output: ${path.resolve(outputFile)}`);
console.log(`Temp:   ${path.resolve(tempDir)}`);

const total = pass1();
const written = pass2(total);

const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log(`Done: ${written.toLocaleString()} IPs sorted into ${path.resolve(outputFile)} in ${secs}s`);
