// "Download" button with a choice of Excel, PDF or CSV. `href` is the export route with the page's filters.
import { useEffect, useRef, useState } from "react";
import { DownloadLink } from "./DownloadLink";
import { Icon } from "./Icons";

export function DownloadMenu({ href, label = "Download", className = "" }: { href: string; label?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const url = (f: string) => `${href}${href.includes("?") ? "&" : "?"}format=${f}`;
  return (
    <div className={`relative inline-block ${className}`} ref={ref}>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} className="btn-secondary h-9 gap-1.5 px-3 text-[13px]">
        <Icon name="download" className="h-4 w-4" />{label}<Icon name="chevron" className={`h-3.5 w-3.5 transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-1 w-44 overflow-hidden rounded-xl bg-white py-1 text-[13px] shadow-[0_0_0_1px_rgba(0,0,0,.08),0_12px_32px_-12px_rgba(0,0,0,.25)]">
          {([["xlsx", "Excel (.xlsx)", "Sheets with totals"], ["pdf", "PDF", "To print or share"], ["csv", "CSV", "Plain rows"]] as const).map(([f, l, sub]) => (
            <div key={f} role="menuitem" onClickCapture={() => setTimeout(() => setOpen(false), 0)}>
              <DownloadLink href={url(f)} title={`Preparing your ${l.split(" ")[0]} file`} className="block px-3 py-2 hover:bg-paper">
                <span className="block font-medium">{l}</span><span className="block text-[11px] text-ink-faint">{sub}</span>
              </DownloadLink>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
