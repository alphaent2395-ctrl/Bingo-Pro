import test from "node:test";
import assert from "node:assert/strict";
import { getAddisAbabaGameHours } from "../worker.js";

function utcForAddis(hour, minute = 0, day = 31) {
  return Date.UTC(2026, 11, day, hour - 3, minute);
}

test("daily game hours open at 08:00 Addis Ababa time (2:00 Ethiopian clock)", () => {
  assert.equal(getAddisAbabaGameHours(utcForAddis(7, 59)).isOpen, false);
  assert.equal(getAddisAbabaGameHours(utcForAddis(8, 0)).isOpen, true);
});

test("daily game hours remain open until but exclude 22:00 Addis Ababa time", () => {
  assert.equal(getAddisAbabaGameHours(utcForAddis(21, 59)).isOpen, true);
  assert.equal(getAddisAbabaGameHours(utcForAddis(22, 0)).isOpen, false);
});

test("after closing, the next opening is 08:00 Addis Ababa time the following day", () => {
  const status = getAddisAbabaGameHours(utcForAddis(22, 0));
  assert.equal(status.nextOpenAt, Date.UTC(2027, 0, 1, 5, 0));
});

test("the opening schedule uses Africa/Addis_Ababa rather than the runtime timezone", () => {
  const status = getAddisAbabaGameHours(Date.UTC(2026, 11, 31, 5, 0));
  assert.equal(status.localTime, "08:00");
  assert.equal(status.isOpen, true);
});
