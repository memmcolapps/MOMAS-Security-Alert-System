import { isPlatformOperator, isPlatformOwner } from "../../../lib/platform-roles";
import { useMe } from "../../../lib/use-me";

// Support can open this page - reading every tenant is the point of the tier -
// so each section asks what the viewer may change rather than assuming the
// answer is "everything". The query is shared with the header by its key.
export function usePlatformTier() {
  const meQuery = useMe();
  const user = meQuery.data?.user;
  return { canWrite: isPlatformOperator(user), canOwn: isPlatformOwner(user) };
}
