import test from "node:test";
import assert from "node:assert/strict";
import { evaluateWin } from "../worker.js";

const grid = Array.from({ length: 5 }, (_, r) =>
  Array.from({ length: 5 }, (_, c) => r * 5 + c + 1)
);
grid[2][2] = "FREE";
const called = cells => cells.map(([r,c]) => grid[r][c]).filter(v => v !== "FREE");

test("Single Line: exactly one complete row", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4]])), "Single Line"));
test("Single Line: exactly one complete column", () => assert.equal(evaluateWin(grid, called([[0,1],[1,1],[2,1],[3,1],[4,1]])), "Single Line"));
test("Two complete rows are not a one-line win", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "line"), "Single Line"));
test("Diagonal: main diagonal", () => assert.equal(evaluateWin(grid, called([[0,0],[1,1],[3,3],[4,4]])), "Diagonal"));
test("Diagonal: opposite diagonal", () => assert.equal(evaluateWin(grid, called([[0,4],[1,3],[3,1],[4,0]])), "Diagonal"));
test("Four Corners", () => assert.equal(evaluateWin(grid, called([[0,0],[0,4],[4,0],[4,4]])), "Four Corners"));
test("Incomplete pattern does not win", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3]])), null));
test("Two Lines: two completed rows", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "two_lines"), "Two Lines"));
test("Two Lines: row and column", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,1],[2,1],[3,1],[4,1]]), "two_lines"), "Two Lines"));
test("Full House: every non-FREE cell called", () => assert.equal(evaluateWin(grid, called(grid.flatMap((row,r)=>row.map((_,c)=>[r,c]))), "full_house"), "Full House"));
test("Configured line mode accepts a second line", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "line"), "Single Line"));
