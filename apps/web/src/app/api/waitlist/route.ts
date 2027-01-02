import { subscribe } from "../../../subscribe";

function handle(request: Request) {
  return subscribe(
    request,
    {
      key: process.env.RESEND_API_KEY,
      topic: process.env.RESEND_WAITLIST_TOPIC_ID,
    },
    (r) => fetch(r),
  );
}

export {
  handle as DELETE,
  handle as GET,
  handle as HEAD,
  handle as OPTIONS,
  handle as PATCH,
  handle as POST,
  handle as PUT,
};
