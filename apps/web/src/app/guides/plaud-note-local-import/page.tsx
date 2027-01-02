import { pageMetadata } from "../../../metadata";
import { SitePage } from "../../../Pages";
import { importPage } from "../../../site";

export const metadata = pageMetadata(importPage);

export default function Page() {
  return <SitePage page={importPage} />;
}
