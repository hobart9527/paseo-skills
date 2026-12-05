// Acceptance-table recognition shared by freeze-check and scenarios-report.
export const ACCEPTANCE_COLUMNS = ['scenario', 'entry', 'tasks', 'verify', 'required', 'result', 'evidence'];

export function cellsOf(line) {
  return String(line || '').split(/(?<!\\)\|/).slice(1, -1)
    .map((cell) => cell.trim().replace(/\\\|/g, '|').replace(/^`|`$/g, ''));
}

export const isAcceptanceRow = (line) => /^\s*\|\s*SCEN-[A-Za-z0-9-]+\s*\|/.test(String(line || ''));

export function parseAcceptanceTable(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const headerLine = lines.find((line) => /^\s*\|.*\|\s*$/.test(line) && /\bScenario\b/i.test(line)) ?? null;
  const headerCells = headerLine === null ? null : cellsOf(headerLine);
  const headerOk = headerLine !== null && headerCells.join('|').toLowerCase() === ACCEPTANCE_COLUMNS.join('|');
  const expectedColumns = headerCells ? headerCells.length : ACCEPTANCE_COLUMNS.length;
  const rows = [];
  const malformed = [];
  const entries = [];
  lines.forEach((line, index) => {
    if (!isAcceptanceRow(line)) return;
    const cells = cellsOf(line);
    const lineNumber = index + 1;
    if (cells.length !== expectedColumns) {
      const problem = { line: lineNumber, cells: cells.length, expectedColumns };
      malformed.push(problem);
      entries.push({ line: lineNumber, malformed: problem });
      return;
    }
    const cell = (idx) => cells[idx] ?? '';
    const scenRaw = cell(0);
    const row = {
      line: lineNumber, scenRaw, scen: scenRaw.toUpperCase(),
      entry: cell(1), tasksRaw: cell(2).trim(), verify: cell(3),
      required: cell(4), result: cell(5), evidence: cell(6),
    };
    rows.push(row);
    entries.push({ line: lineNumber, row });
  });
  return { headerLine, headerOk, expectedColumns, rows, malformed, entries };
}
