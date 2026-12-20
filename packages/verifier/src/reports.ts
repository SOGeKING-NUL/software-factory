import { SaxesParser } from "saxes";

export type TestCase = {
  className: string;
  file?: string;
  name: string;
  status: "passed" | "failed" | "error" | "skipped";
  durationMs: number;
  collectionError?: boolean;
};

function milliseconds(value: unknown): number {
  const seconds = Number(value ?? 0);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 0;
}

export function parseJUnit(xml: string): TestCase[] {
  const parser = new SaxesParser({ xmlns: true });
  const tests: TestCase[] = [];
  const suites: { name: string; file?: string }[] = [];
  let depth = 0;
  let current: TestCase | undefined;
  let caseDepth = 0;
  parser.on("doctype", () => {
    throw new Error("JUnit documents must not contain a DOCTYPE");
  });
  parser.on("opentag", ({ local, attributes }) => {
    depth++;
    if (depth === 1 && local !== "testsuites" && local !== "testsuite") {
      throw new Error("Expected a JUnit testsuite or testsuites root");
    }
    if (local === "testsuite") {
      const file = attributes.file?.value;
      suites.push({ name: attributes.name?.value ?? "", ...(file ? { file } : {}) });
    }
    if (local === "testcase") {
      if (current || !suites.length || !attributes.name?.value) {
        throw new Error("Invalid JUnit testcase");
      }
      const suite = suites.at(-1);
      const file = attributes.file?.value || suite?.file;
      current = {
        className: attributes.classname?.value || suite?.name || "",
        ...(file ? { file } : {}),
        name: attributes.name.value,
        status: "passed",
        durationMs: milliseconds(attributes.time?.value),
      };
      caseDepth = depth;
    }
    if (current && depth === caseDepth + 1) {
      if (local === "error") {
        current.status = "error";
        if (attributes.message?.value === "collection failure") current.collectionError = true;
      }
      if (local === "failure" && current.status !== "error") current.status = "failed";
      if (local === "skipped" && current.status === "passed") current.status = "skipped";
    }
  });
  parser.on("closetag", ({ local }) => {
    if (local === "testcase" && current) {
      tests.push(current);
      current = undefined;
    }
    if (local === "testsuite") suites.pop();
    depth--;
  });
  parser.write(xml).close();
  return tests;
}

export function parseGoReport(report: string, packageBuildFailures?: Set<string>): TestCase[] {
  const tests: TestCase[] = [];
  for (const line of report.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (
      typeof event?.Package === "string" &&
      event.Action === "fail" &&
      // The package's own tests, or its external `_test` package.
      (event.FailedBuild === `${event.Package} [${event.Package}.test]` ||
        event.FailedBuild === `${event.Package}_test [${event.Package}.test]`)
    ) {
      packageBuildFailures?.add(event.Package);
    }
    if (typeof event?.Test !== "string" || typeof event?.Package !== "string") continue;
    const status =
      event.Action === "pass"
        ? "passed"
        : event.Action === "fail"
          ? "failed"
          : event.Action === "skip"
            ? "skipped"
            : undefined;
    if (status) {
      tests.push({
        className: event.Package,
        name: event.Test,
        status,
        durationMs: milliseconds(event.Elapsed),
      });
    }
  }
  return tests;
}
