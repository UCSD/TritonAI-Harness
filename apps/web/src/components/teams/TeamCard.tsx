import type { ReactNode } from "react";

/** The boxes and rows the Teams page is made of. */
function Root({ children }: { children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground">
      {children}
    </section>
  );
}

function Header({
  title,
  count,
  detail,
  children,
}: {
  title: string;
  count?: number;
  detail?: string;
  /** The card's own actions. */
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-3 px-4 py-2">
      <div className="min-w-0 space-y-1">
        <h3 className="text-sm font-semibold">
          {title}
          {count === undefined ? null : (
            <span className="ms-2 font-normal text-muted-foreground tabular-nums">{count}</span>
          )}
        </h3>
        {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  );
}

/** Rows under a card's header. */
function List({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-border border-t border-border">{children}</ul>;
}

function Row({
  icon,
  title,
  detail,
  warning,
  onOpen,
  openLabel,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  warning?: string | null;
  /** Makes the row's text open something; its other actions stay separate. */
  onOpen?: () => void;
  openLabel?: string;
  children?: ReactNode;
}) {
  const text = (
    <>
      <span className="block truncate text-sm font-medium">{title}</span>
      {detail ? (
        <span className="mt-0.5 block text-xs wrap-anywhere text-muted-foreground">{detail}</span>
      ) : null}
      {warning ? <span className="mt-0.5 block text-xs text-destructive">{warning}</span> : null}
    </>
  );
  return (
    <li className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 has-[[data-row-open]:hover]:bg-accent/40">
      {icon ? <span className="shrink-0 text-muted-foreground">{icon}</span> : null}
      {onOpen ? (
        <button
          type="button"
          data-row-open=""
          aria-label={openLabel}
          className="min-w-52 flex-1 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={onOpen}
        >
          {text}
        </button>
      ) : (
        <div className="min-w-52 flex-1">{text}</div>
      )}
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </li>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="border-t border-border px-4 py-3.5 text-sm text-muted-foreground">{children}</p>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="border-t border-border px-4 py-3 text-sm text-destructive">
      {children}
    </p>
  );
}

export const TeamCard = { Root, Header, List, Row, Empty, Problem };
