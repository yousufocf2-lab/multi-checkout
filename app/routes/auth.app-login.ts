// The phone app opens this after a Google login in the phone's browser (one-time code): logs the app in.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { finishAppLogin } from "~/lib/social-login.server";

export const loader = ({ request }: LoaderFunctionArgs) => finishAppLogin(request);
