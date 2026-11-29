import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

type StartRuntime = () => () => void;
const RuntimeContext = createContext<((start: StartRuntime) => void) | null>(null);

function createRuntimeOwner() {
  let stop: (() => void) | null = null;
  return {
    activate: (start: StartRuntime) => {
      stop ??= start();
    },
    dispose: () => {
      stop?.();
      stop = null;
    },
  };
}

export function BrowserRuntimeOwner({ children }: { children: ReactNode }) {
  const [owner] = useState(createRuntimeOwner);
  useEffect(() => owner.dispose, [owner]);
  return <RuntimeContext value={owner.activate}>{children}</RuntimeContext>;
}

export function useStartBrowserRuntime(start: StartRuntime) {
  const activate = useContext(RuntimeContext);
  if (!activate) throw new Error("Browser runtime owner is missing");
  useEffect(() => activate(start), [activate, start]);
}
