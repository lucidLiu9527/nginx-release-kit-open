import { authenticated } from "@/lib/security";
import Console from "@/components/console";
import Login from "@/components/login";
export const dynamic = "force-dynamic";
export default async function Page() {
  return (await authenticated()) ? <Console /> : <Login />;
}
