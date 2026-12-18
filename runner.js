"use strict";

const presetSelect = document.getElementById("preset");
const pasInput = document.getElementById("pasfile");
const pcodeInput = document.getElementById("pcodefile");
const sourceEl = document.getElementById("source");
const optListing = document.getElementById("opt-listing");
const optPcode = document.getElementById("opt-pcode");
const stdinInput = document.getElementById("stdin");
const runButton = document.getElementById("run");
const stopButton = document.getElementById("stop");
const clearButton = document.getElementById("clear");
const statusEl = document.getElementById("status");
const outputEl = document.getElementById("output");

let worker = null;
let runId = 0;

const PRESETS = {
  hello: `program hello(output);
var i, s: integer;
begin
  s := 0;
  for i := 1 to 10 do s := s + i;
  writeln('Hello from Pascal-P5 in WebAssembly! sum(1..10) = ', s:1)
end.
`,
  qs: `program qs(output);
var a: array [1..10] of integer; i: integer;
procedure sort(l, r: integer);
var i, j, x, t: integer;
begin
  i := l; j := r; x := a[(l + r) div 2];
  repeat
    while a[i] < x do i := i + 1;
    while x < a[j] do j := j - 1;
    if i <= j then begin t := a[i]; a[i] := a[j]; a[j] := t; i := i + 1; j := j - 1 end
  until i > j;
  if l < j then sort(l, j);
  if i < r then sort(i, r)
end;
begin
  for i := 1 to 10 do a[i] := (i * 37) mod 11;
  write('Before:');
  for i := 1 to 10 do write(a[i]:3);
  writeln;
  sort(1, 10);
  write('After: ');
  for i := 1 to 10 do write(a[i]:3);
  writeln
end.
`,
  primes: `program primes(output);
const limit = 200;
var flags: array [2..limit] of boolean;
    i, k, count: integer;
begin
  for i := 2 to limit do flags[i] := true;
  count := 0;
  for i := 2 to limit do
    if flags[i] then begin
      count := count + 1;
      write(i:4);
      if count mod 10 = 0 then writeln;
      k := i + i;
      while k <= limit do begin
        flags[k] := false;
        k := k + i
      end
    end;
  writeln;
  writeln('Total primes <= ', limit:1, ': ', count:1)
end.
`,
  fib: `program fib(output);
var i: integer;
function f(n: integer): integer;
begin
  if n <= 1 then f := n
  else f := f(n - 1) + f(n - 2)
end;
begin
  for i := 0 to 15 do
    writeln('fib(', i:2, ') = ', f(i):1)
end.
`
};

sourceEl.value = PRESETS.hello;

function finish(message) {
  runId++;
  if (worker) worker.terminate();
  worker = null;
  runButton.disabled = false;
  stopButton.disabled = true;
  statusEl.textContent = message;
}

presetSelect.addEventListener("change", () => {
  pasInput.value = "";
  pcodeInput.value = "";
  sourceEl.value = PRESETS[presetSelect.value] || "";
  runButton.textContent = "Compile & Run";
  statusEl.textContent = "Loaded example: " + presetSelect.value + ".pas";
});

pasInput.addEventListener("change", async () => {
  if (pasInput.files.length > 0) {
    pcodeInput.value = "";
    sourceEl.value = await pasInput.files[0].text();
    runButton.textContent = "Compile & Run";
    statusEl.textContent = "Loaded Pascal source: " + pasInput.files[0].name;
  }
});

pcodeInput.addEventListener("change", () => {
  if (pcodeInput.files.length > 0) {
    runButton.textContent = "Run P-code";
    statusEl.textContent = "Loaded P-code file: " + pcodeInput.files[0].name;
  } else {
    runButton.textContent = "Compile & Run";
  }
});

clearButton.addEventListener("click", () => {
  outputEl.textContent = "";
});

runButton.addEventListener("click", async () => {
  runButton.disabled = true;
  stopButton.disabled = false;
  outputEl.textContent = "";
  const currentRun = ++runId;

  try {
    let payload;
    let transfers = [];
    if (pcodeInput.files.length > 0) {
      const pcodeBytes = await pcodeInput.files[0].arrayBuffer();
      if (currentRun !== runId) return;
      payload = {
        mode: "pcode",
        pcode: pcodeBytes,
        stdin: stdinInput.value || ""
      };
      transfers = [pcodeBytes];
      statusEl.textContent = "Running P-code (" + pcodeInput.files[0].name + ")...";
    } else {
      const src = sourceEl.value;
      if (!src.trim()) {
        finish("Enter or load a Pascal program first.");
        return;
      }
      payload = {
        mode: "pascal",
        source: src,
        showListing: optListing.checked,
        showPcode: optPcode.checked,
        stdin: stdinInput.value || ""
      };
      statusEl.textContent = "Compiling & running Pascal-P5...";
    }

    worker = new Worker("p5-worker.js");
    worker.onmessage = ({ data }) => {
      if (currentRun !== runId) return;
      if (data.type === "output") outputEl.append(document.createTextNode(data.text));
      else if (data.type === "done") finish(data.message);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (currentRun === runId) finish("Error: " + event.message);
    };
    worker.postMessage(payload, transfers);
  } catch (error) {
    if (currentRun === runId) finish("Error: " + error.message);
  }
});

stopButton.addEventListener("click", () => finish("Stopped."));
