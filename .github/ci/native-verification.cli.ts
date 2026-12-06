import {
  attemptErrors,
  releaseSelectionErrors,
  verificationErrors,
} from "./native-verification.ts";

const input: unknown = JSON.parse(process.env.NEEDS ?? "{}");
const errors = process.argv.includes("--release")
  ? releaseSelectionErrors(input)
  : [
      ...attemptErrors(
        process.env.PREPARE_ATTEMPT ?? "",
        process.env.GITHUB_RUN_ATTEMPT ?? "",
        process.env.RELEASE === "true",
      ),
      ...verificationErrors(input, false),
    ];
for (const error of errors) console.error(error);
if (errors.length) process.exitCode = 1;
