import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ACCOUNT_COOKIE, accountFromToken } from "@/lib/account";
import { ProspectDashboard } from "@/components/ProspectDashboard";

export default async function HomePage() {
  const token = (await cookies()).get(ACCOUNT_COOKIE)?.value;
  const account = token && process.env.DATABASE_URL?.trim()
    ? await accountFromToken(token).catch(() => null) : null;
  if (!account) redirect("/login");
  return <ProspectDashboard account={account} />;
}
