// Lost / stolen parcel claims: labels shared by the server and the page.
import type { LostClaimStatus } from "~/db/schema";

export const CLAIM_STATUS: { id: LostClaimStatus; label: string }[] = [
  { id: "open", label: "Not claimed yet" },
  { id: "claimed", label: "Claim filed" },
  { id: "received", label: "Money received" },
  { id: "rejected", label: "Rejected" },
];
