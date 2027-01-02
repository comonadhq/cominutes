import { pageMetadata } from "../../metadata";
import { SitePage } from "../../Pages";
import { aboutPage } from "../../site";

export const metadata = pageMetadata(aboutPage);

export default function Page() {
  return <SitePage page={aboutPage} />;
}
