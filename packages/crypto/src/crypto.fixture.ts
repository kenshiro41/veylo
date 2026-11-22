import { beforeAll } from "vite-plus/test";
import { setup } from "./index";
export let initial: Awaited<ReturnType<typeof setup>>;
export const password = "my very private master password";
const beforeAllFixture1 = async () => {
  initial = await setup(password);
};
export function registerFixtureHooks() {
  beforeAll(beforeAllFixture1);
}
