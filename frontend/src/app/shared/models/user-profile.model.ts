export interface UserProfile {
  email: string;
  name: string;
  surname: string;
  phone: string;
  phoneCode: string;
  emailVerified: boolean;
  picture?: string;
  discountPercentage?: number | null;
}

export interface Car {
  id: string;
  userId: string;
  /** Names from the vehicle lists (null only for a few old cars with junk values). */
  carBrand: string | null;
  carModel: string | null;
  carColor: string | null;
  carBrandId: string | null;
  carModelId: string | null;
  carColorId: string | null;
  plateNo: string;
  createdAt: Date;
  updatedAt: Date;
}