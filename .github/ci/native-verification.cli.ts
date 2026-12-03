import { verificationErrors } from "./native-verification.ts";

const errors = verificationErrors(
  JSON.parse(process.env.NEEDS ?? "{}"),
  process.env.PILOT === "true",
  process.env.CANCELLED === "true",
);
for (const error of errors) console.error(error);
if (errors.length) process.exitCode = 1;
