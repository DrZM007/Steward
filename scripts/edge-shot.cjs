/**
 * Steward — Multi-Site Inventory Management System
 * Created by Dr Ziyaad Moolla
 *
 * Copyright (c) 2026 Dr Ziyaad Moolla. All rights reserved.
 * Proprietary. Unauthorised use, reproduction, or distribution is prohibited.
 */

/**
 * Screenshots an HTML file with headless Edge, which is already installed on
 * this machine, so rasterising needs no downloads. Used by build-brand.cjs and
 * brand-contact-sheet.cjs. Override the binary with STEWARD_EDGE.
 *
 * Three traps, each found the hard way on 2026-10-01:
 *  - Without its own --user-data-dir, an Edge window the user already has open
 *    absorbs the launch and no screenshot is written, with exit status 0.
 *  - msedge.exe can hand off to a child browser process and exit at once (it
 *    started doing so after Edge updated itself mid-session), so the
 *    launcher's exit says nothing about the screenshot. Wait for a complete
 *    PNG, then for the profile lock to clear before the profile is reused.
 *  - A sandboxed shell may stop Edge starting at all. Run builds from an
 *    ordinary terminal.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EDGE = process.env.STEWARD_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const fileUrl = (p) => `file:///${path.resolve(p).split(path.sep).join('/')}`;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** True once the file is a complete PNG (ends in an IEND chunk). */
function completePng(file) {
  try {
    const b = fs.readFileSync(file);
    return b.length > 12 && b.toString('ascii', b.length - 8, b.length - 4) === 'IEND';
  } catch { return false; }
}

let shots = 0;

/**
 * Screenshots `htmlFile` at w x h. `work` holds the profiles and must be a
 * long (non-8.3) path. Every shot gets a FRESH profile: Edge forwards a launch
 * to any live process already holding the same profile, and that process
 * ignores --screenshot, so reusing one profile failed at random shots once a
 * previous child outlived its lockfile (2026-10-01).
 */
function edgeScreenshot(htmlFile, w, h, work, { transparent = true } = {}) {
  shots += 1;
  const profile = path.join(work, `profile-${shots}`);
  const shot = path.join(work, `shot-${shots}.png`);
  fs.rmSync(shot, { force: true });
  const label = `${path.basename(htmlFile)} at ${w}x${h}`;
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', `--user-data-dir=${profile}`,
    '--force-device-scale-factor=1', `--window-size=${w},${h}`, `--screenshot=${shot}`,
  ];
  if (transparent) args.push('--default-background-color=00000000');
  const r = spawnSync(EDGE, [...args, fileUrl(htmlFile)], { encoding: 'utf8', timeout: 120000 });
  if (r.error) throw new Error(`could not start Edge for ${label}: ${r.error.message}`);

  const deadline = Date.now() + 60000;
  while (!completePng(shot)) {
    if (Date.now() > deadline) throw new Error(`Edge wrote no complete screenshot for ${label} within 60 s`);
    sleep(150);
  }
  const lock = path.join(profile, 'lockfile');
  while (fs.existsSync(lock) && Date.now() < deadline) sleep(150);

  const png = fs.readFileSync(shot);
  const pw = png.readUInt32BE(16);
  const ph = png.readUInt32BE(20);
  if (pw !== w || ph !== h) throw new Error(`Edge produced ${pw}x${ph} for ${label}, wanted ${w}x${h}`);
  return png;
}

/**
 * Removes a work folder. Edge's child processes can hold profile files for a
 * moment after the lock clears, so retry, and only warn if it still fails: a
 * leftover temp folder must not fail a build whose outputs are complete.
 */
function removeWork(work) {
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    console.warn(`
WARN could not remove temp folder ${work}: ${error.code}; safe to delete by hand`);
  }
}

module.exports = { edgeScreenshot, fileUrl, removeWork };
