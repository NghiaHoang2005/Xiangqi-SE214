import type { AccountView } from '@xiangqi/shared';
import { create } from 'zustand';

interface AccountState {
  /** The signed-in account, or null while playing as a guest (US-39). */
  account: AccountView | null;
  setAccount: (account: AccountView | null) => void;
}

export const useAccountStore = create<AccountState>((set) => ({
  account: null,
  setAccount: (account) => set({ account }),
}));
