import { verificationErrors } from "./native-verification.ts";

const input: unknown = JSON.parse(process.env.NEEDS ?? "{}");
const errors = verificationErrors(
  input,
  process.env.PILOT === "true",
  process.env.CANCELLED === "true",
);
for (const error of errors) console.error(error);
if (errors.length) process.exitCode = 1;
