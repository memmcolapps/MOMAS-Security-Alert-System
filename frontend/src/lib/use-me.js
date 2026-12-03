import { useQuery } from "@tanstack/react-query";
import { getMe } from "./api";

// The signed-in user. Every page reads it from this one cached query, so it is
// fetched once a minute at most and every page agrees on who is signed in.
export const ME_QUERY = { queryKey: ["me"], queryFn: getMe, staleTime: 60_000 };

/** The react-query result for /api/auth/me; the user is `data?.user`. */
export function useMe({ enabled = true } = {}) {
  return useQuery({ ...ME_QUERY, enabled });
}
