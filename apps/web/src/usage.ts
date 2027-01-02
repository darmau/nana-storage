import { useQuery } from "@tanstack/react-query";
import type { UsageStatus } from "@nana/shared";
import { api } from "./api";

export const useUsage = () => useQuery({ queryKey: ["usage"], queryFn: () => api<UsageStatus>("/usage"), staleTime: 30_000, retry: false });
