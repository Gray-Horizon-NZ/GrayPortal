import { StoreData } from "@/terminal/store";
import { OwnersCut } from "@/terminal/screens/Finance";
import { loadClients, loadMoney, loadOwners, loadWithdrawals } from "@/terminal/load";

// Owner's Cut in the terminal concept's layout, on the live calculator's
// inputs (real recurring income, expenses, dev-cost splits and year-to-date
// income for the NZ tax brackets). Past periods stay at /finance/personal/history.
// One-off client payments (oneOffs) count toward this month's gross, so the
// screen needs them alongside the owners and withdrawals.
export default async function OwnersCutPage() {
  const clientsP = loadClients();
  const [owners, withdrawals, money] = await Promise.all([loadOwners(), loadWithdrawals(), clientsP.then(loadMoney)]);
  return (
    <StoreData data={{ owners, withdrawals, oneOffs: money.oneOffs }}>
      <OwnersCut />
    </StoreData>
  );
}
