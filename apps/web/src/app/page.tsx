import { App } from "../App";
import { loadHome } from "../home";
import { pageMetadata } from "../metadata";
import { homePage } from "../site";
import { StructuredData } from "../StructuredData";

export const metadata = pageMetadata(homePage);

export default function Page() {
  return (
    <>
      <StructuredData page={homePage} />
      <App {...loadHome()} />
    </>
  );
}
