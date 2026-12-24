import { Type } from '@sinclair/typebox';

// Latitude stops at 85 because that is the range Redis GEO can index.
export const Lat = Type.Number({ minimum: -85, maximum: 85, examples: [12.9716] });
export const Lng = Type.Number({ minimum: -180, maximum: 180, examples: [77.5946] });
export const LatLng = Type.Object({ lat: Lat, lng: Lng });

export const ErrorBody = Type.Object(
  {
    error: Type.Object({
      code: Type.String({ description: 'Stable machine-readable code' }),
      message: Type.String(),
      details: Type.Optional(Type.Any()),
      request_id: Type.String(),
    }),
  },
  { description: 'Every error on every route has this shape' },
);

const Nullable = (t: 'string' | 'integer') => Type.Unsafe<any>({ type: [t, 'null'] });
export const OrderBody = Type.Object(
  {
    id: Type.String(),
    status: Type.String({ description: 'PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED or CANCELLED' }),
    total: Type.Number({ description: 'Rupees' }),
    payment_status: Type.String(),
    customer_id: Type.String(),
    restaurant_id: Type.String(),
    rider_id: Nullable('string'),
    eta_seconds: Nullable('integer'),
    eta_at: Nullable('string'),
    promised_at: Type.String(),
  },
  { additionalProperties: true },
);
export const IdParam = Type.Object({ id: Type.String() });
export const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, ErrorBody]));
export const secured = [{ bearer: [] }];
