import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";

type StartRuntime = () => () => void;
const RuntimeContext = createContext<((start: StartRuntime) => void) | null>(null);

export function BrowserRuntimeOwner({ children }: { children: ReactNode }) {
  const stop = useRef<(() => void) | null>(null);
  const activate = (start: StartRuntime) => {
    stop.current ??= start();
  };
  useEffect(
    () => () => {
      stop.current?.();
      stop.current = null;
    },
    [],
  );
  return <RuntimeContext value={activate}>{children}</RuntimeContext>;
}

export function useStartBrowserRuntime(start: StartRuntime) {
  const activate = useContext(RuntimeContext);
  if (!activate) throw new Error("Browser runtime owner is missing");
  useEffect(() => activate(start), [activate, start]);
}
