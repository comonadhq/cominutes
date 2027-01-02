import { pageMetadata } from "../../../metadata";
import { SitePage } from "../../../Pages";
import { comparePage } from "../../../site";

export const metadata = pageMetadata(comparePage);

export default function Page() {
  return <SitePage page={comparePage} />;
}
