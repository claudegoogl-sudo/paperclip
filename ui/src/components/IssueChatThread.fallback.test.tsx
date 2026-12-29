// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { IssueChatThread } from "./IssueChatThread";

const BROKEN = "this body cannot render";

vi.mock("./MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: string }) => {
    if (children.includes("this body cannot render")) throw new URIError("URI malformed");
    return <div data-testid="markdown-body">{children}</div>;
  },
}));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/issues/issue", hash: "", search: "", key: "test", state: null }),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const comment = (id: string, body: string) => ({
  id,
  companyId: "company",
  issueId: "issue",
  authorType: "user" as const,
  authorAgentId: null,
  authorUserId: "board",
  body,
  presentation: null,
  metadata: null,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  updatedAt: new Date("2026-12-01T10:00:00Z"),
});

describe("IssueChatThread fallback transcript", () => {
  it("shows the raw text of a body that also fails in the fallback", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ThemeProvider>
            <TooltipProvider>
              <IssueChatThread
                comments={[comment("broken", BROKEN), comment("fine", "a normal body")]}
                issueId="issue"
                issueStatus="done"
                onAdd={async () => {}}
                showComposer={false}
              />
            </TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("Showing a safe fallback transcript");
    expect(container.textContent).toContain(BROKEN);
    expect(
      [...container.querySelectorAll('[data-testid="markdown-body"]')].map((node) => node.textContent),
    ).toEqual(["a normal body"]);
  });
});
