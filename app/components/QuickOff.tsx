// Quick discount on a call: −₹50 / −₹100 take that much off the price each tap. For team members the price
// can't go below `floorPaise` (13.16% off the selling price); 0 = no limit (the store owner).
import { formatINR as inr } from "~/lib/pricing";

export function QuickOff({ pricePaise, floorPaise, disabled, onChange }: { pricePaise: number; floorPaise: number; disabled?: boolean; onChange: (paise: number) => void }) {
  const low = floorPaise > 0 && pricePaise < floorPaise;
  const btn = (rupees: number) => {
    const next = pricePaise - rupees * 100;
    const blocked = disabled || next < Math.max(floorPaise, 0);
    return (
      <button key={rupees} type="button" disabled={blocked} onClick={() => onChange(next)}
        title={blocked && !disabled && floorPaise ? `Lowest allowed: ${inr(floorPaise)}` : `₹${rupees} off`}
        className="h-6 rounded-md bg-[#fff4e5] px-1.5 text-[11.5px] font-semibold text-[#8a4b00] hover:bg-[#ffe7c2] disabled:cursor-not-allowed disabled:opacity-35">−₹{rupees}</button>
    );
  };
  return (
    <span className="flex basis-full items-center justify-end gap-1 pl-11">
      {floorPaise > 0 && <span className={`mr-auto text-[11px] ${low ? "font-medium text-[#b42318]" : "text-ink-faint"}`}>{low ? `Too low: lowest is ${inr(floorPaise)}` : `Lowest ${inr(floorPaise)}`}</span>}
      {btn(50)}{btn(100)}
    </span>
  );
}

/** True when any line is priced below what a team member may give. */
export const belowFloor = (lines: { pricePaise: number; floorPaise: number }[]) => lines.some((l) => l.floorPaise > 0 && l.pricePaise < l.floorPaise);
