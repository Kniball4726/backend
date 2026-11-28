import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { COLLECTION_NAMES } from '../../../database/json-schemas/collections.json-schema';

export type CategoryDocument = HydratedDocument<Category>;

@Schema({
  collection: COLLECTION_NAMES.CATEGORIES,
  timestamps: true,
  versionKey: false,
})
export class Category {
  @Prop({ type: Types.ObjectId, default: null, index: true })
  companyId: Types.ObjectId | null;

  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, lowercase: true, trim: true })
  slug: string;

  @Prop({ type: String, default: '#2563EB' })
  colorHex: string | null;

  @Prop({ required: true, default: 0 })
  sortOrder: number;

  @Prop({ required: true, default: true })
  isActive: boolean;

  createdAt: Date;
  updatedAt: Date;
}

export const CategorySchema = SchemaFactory.createForClass(Category);
CategorySchema.index({ companyId: 1, slug: 1 }, { unique: true });
