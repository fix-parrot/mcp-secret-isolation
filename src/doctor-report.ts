/** The doctor's report: one rendering for each check state, the problem count and the summary. */

"use strict";

type CheckStatus = "ok" | "skip" | "fail";

// One check's outcome: a label, its state, the fix for a failure (absent when no remedy is known)
// and the file the label talks about, which the reporter appends as " (path)".
type CheckResult = {
  label: string;
  status: CheckStatus;
  fix?: string;
  file?: string;
};

export type DoctorReport = {
  readonly problems: number;
  check: (result: CheckResult) => void;
  summary: () => void;
};

// One reader and one writer: the checks describe an outcome and the report owns every rendering,
// so a skip is counted and worded like its sibling states.
export function createReport(): DoctorReport {
  const write = (line: string) => process.stdout.write(`${line}\n`);
  let problems = 0;
  return {
    get problems() {
      return problems;
    },
    check({ label, status, fix = null, file }) {
      const subject = file === undefined ? label : `${label} (${file})`;
      if (status === "ok") {
        write(`OK   ${subject}`);
        return;
      }
      if (status === "skip") {
        write(`SKIP ${subject}`);
        return;
      }
      problems += 1;
      write(`FAIL ${subject}`);
      if (fix) write(`     fix: ${fix}`);
    },
    summary() {
      write(
        problems > 0 ? `\n${problems} problem(s) found` : "\nno problems found",
      );
    },
  };
}
