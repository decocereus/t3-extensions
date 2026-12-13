import type { ComponentType, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { connect, message, type Init, type NoticeLevel, type ViewStorage } from "./index.ts";
import { Button } from "./ui.tsx";

/** What every tool page receives. */
export interface ToolProps {
  current: Init["project"];
  /** Base for `call` and `resourceUrl`. It expires with the view, so never store it. */
  url: string;
  /** Identifies this mounted view to the extension server. */
  view: string;
  storage: ViewStorage;
  /** Canonical IDs of the enabled extensions. */
  available: string[];
  /** Whether this view is currently visible in T3 Code and the window is not hidden. */
  visible: boolean;
  /** Adds text and a JPEG to the T3 draft. */
  brief: (text: string, frame: File) => Promise<void>;
  copy: (text: string) => Promise<void>;
  notify: (level: NoticeLevel, text: string) => void;
  /** Opens another extension's `<id>.main` view. */
  openTool: (id: string) => void;
  close: () => void;
}

function ViewStatus({ children, role = "status" }: { children: ReactNode; role?: string }) {
  return (
    <div data-slot="view-status" role={role}>
      {children}
    </div>
  );
}

/** Connects to T3 Code and renders a tool page into `#root`. */
export async function mount(Page: ComponentType<ToolProps>) {
  // A file dropped outside a drop target would otherwise replace the page.
  for (const type of ["dragover", "drop"])
    window.addEventListener(type, (event) => event.preventDefault());

  const root = createRoot(document.getElementById("root")!, {
    onUncaughtError(error) {
      console.error(error);
      root.render(
        <ViewStatus role="alert">
          {message(error)}
          <Button size="sm" variant="outline" onClick={() => render()}>
            Try again
          </Button>
        </ViewStatus>,
      );
    },
  });
  let render = () => {};
  root.render(<ViewStatus>Opening…</ViewStatus>);
  try {
    const extension = await connect();
    const notify = (level: NoticeLevel, text: string) =>
      void extension.notify(level, text).catch(console.error);
    const report = (error: unknown) => notify("error", message(error));
    extension.storage.onError((error) =>
      notify("error", "Could not save this view's settings. " + error.message),
    );
    let props: ToolProps = {
      current: extension.project,
      url: extension.resourceBase,
      view: extension.viewInstanceId,
      storage: extension.storage,
      available: extension.available,
      visible: extension.visible,
      brief: extension.brief,
      copy: extension.copy,
      notify,
      openTool: (id) => void extension.openView(id + ".main").catch(report),
      close: () => void extension.close().catch(report),
    };
    render = () => root.render(<Page {...props} />);
    extension.onVisibility((visible) => {
      props = { ...props, visible };
      render();
    });
    extension.onEvent((name, data) => {
      if (name !== "extensions.changed") return;
      props = { ...props, available: (data as { available: string[] }).available };
      render();
    });
    extension.onDispose((reason) => {
      render = () => {};
      root.render(<ViewStatus>{reason || "This view closed."}</ViewStatus>);
    });
    render();
  } catch (error) {
    root.render(<ViewStatus role="alert">{message(error)}</ViewStatus>);
  }
}
