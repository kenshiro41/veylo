import { Dexie } from "dexie";

// Vitest Browser Mode serves tests from localhost, which turns Dexie.debug on by default.
// In Chromium (where console.createTask exists), Dexie logs console.trace(err) for every
// rejected table transaction — including expected fault-injection tests — flooding stderr.
Dexie.debug = false;
