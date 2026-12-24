import { createFileRoute } from "@tanstack/react-router";
import * as z from "zod/mini";
import { NativeAuthorizePage } from "@/components/native-authorize-page";
import { pageHead } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";

const text = z.catch(z.optional(z.string()), undefined);
const searchSchema = z.object({
  platform: text,
  redirect_uri: text,
  code_challenge: text,
  code_challenge_method: text,
  state: text,
  device_name: text,
});

export const Route = createFileRoute("/native/authorize")({
  head: () =>
    pageHead(
      m.native_authorize_title(),
      m.native_authorize_document_description(),
      "/native/authorize",
    ),
  // Every parameter comes from the app's URL. The schema only keeps the text
  // ones; `parseNativeAuthorization` decides whether they are acceptable.
  validateSearch: (search) => searchSchema.parse(search),
  component: NativeAuthorizeRoute,
});

function NativeAuthorizeRoute() {
  return <NativeAuthorizePage search={Route.useSearch()} />;
}
