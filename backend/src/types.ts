export type UserRole = 'admin' | 'user';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  hasOnboarding: boolean;
}

export type WeightMap = Record<string, number>;
