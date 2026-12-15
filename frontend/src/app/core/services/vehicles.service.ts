import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, map, of, shareReplay, tap, catchError } from 'rxjs';
import { ApiService } from './api.service';
import { VEHICLE_OTHER, VehicleBrand, VehicleListItem, VehicleLists } from '../../shared/models/vehicle.model';

interface ListsResponse {
  success: boolean;
  data: VehicleLists;
}
interface AddResponse {
  success: boolean;
  data: VehicleListItem;
  created: boolean;
}

/**
 * The vehicle brand / model / color lists, loaded once per app session and shared by every form.
 * Adding an entry (signed-in users only) updates the cached lists, so every open dropdown sees it.
 */
@Injectable({ providedIn: 'root' })
export class VehiclesService {
  private readonly api = inject(ApiService);
  private request$: Observable<VehicleLists> | null = null;

  /** null until loaded. */
  readonly lists = signal<VehicleLists | null>(null);
  readonly brands = computed(() => this.lists()?.brands ?? []);
  readonly colors = computed(() => this.lists()?.colors ?? []);

  /** Loads the lists if not loaded yet (also fine to call from several components at once). */
  ensureLoaded(): Observable<VehicleLists> {
    const loaded = this.lists();
    if (loaded) return of(loaded);
    if (!this.request$) {
      this.request$ = this.api.get<ListsResponse>('/vehicles').pipe(
        map((res) => res.data),
        tap((lists) => this.lists.set(lists)),
        catchError((err) => {
          this.request$ = null; // allow a retry next time
          throw err;
        }),
        shareReplay(1),
      );
    }
    return this.request$;
  }

  /** Forgets the cached lists (e.g. to pick up entries others added); the next ensureLoaded fetches again. */
  refresh(): Observable<VehicleLists> {
    this.lists.set(null);
    this.request$ = null;
    return this.ensureLoaded();
  }

  brand(id: string | null | undefined): VehicleBrand | undefined {
    return id ? this.brands().find((b) => b.id === id) : undefined;
  }

  modelsOf(brandId: string | null | undefined): VehicleListItem[] {
    return this.brand(brandId)?.models ?? [];
  }

  isOther(item: VehicleListItem | undefined): boolean {
    return item?.name === VEHICLE_OTHER;
  }

  /** Name for an id of the given list ('' when unknown or not loaded yet). */
  nameOf(kind: 'brand' | 'model' | 'color', id: string | null | undefined): string {
    if (!id) return '';
    if (kind === 'brand') return this.brand(id)?.name ?? '';
    if (kind === 'color') return this.colors().find((c) => c.id === id)?.name ?? '';
    for (const b of this.brands()) {
      const m = b.models.find((x) => x.id === id);
      if (m) return m.name;
    }
    return '';
  }

  addBrand(name: string): Observable<VehicleListItem> {
    return this.api.post<AddResponse>('/vehicles/brands', { name }).pipe(
      map((res) => res.data),
      tap((item) =>
        this.patch((l) => ({
          ...l,
          brands: l.brands.some((b) => b.id === item.id) ? l.brands : sortItems([...l.brands, { ...item, models: [] }]),
        })),
      ),
    );
  }

  addModel(brandId: string, name: string): Observable<VehicleListItem> {
    return this.api.post<AddResponse>(`/vehicles/brands/${brandId}/models`, { name }).pipe(
      map((res) => res.data),
      tap((item) =>
        this.patch((l) => ({
          ...l,
          brands: l.brands.map((b) =>
            b.id !== brandId || b.models.some((m) => m.id === item.id) ? b : { ...b, models: sortItems([...b.models, item]) },
          ),
        })),
      ),
    );
  }

  addColor(name: string): Observable<VehicleListItem> {
    return this.api.post<AddResponse>('/vehicles/colors', { name }).pipe(
      map((res) => res.data),
      tap((item) =>
        this.patch((l) => ({
          ...l,
          colors: l.colors.some((c) => c.id === item.id) ? l.colors : sortItems([...l.colors, item]),
        })),
      ),
    );
  }

  private patch(change: (lists: VehicleLists) => VehicleLists): void {
    const current = this.lists();
    if (current) this.lists.set(change(current));
  }
}

/** Alphabetical, OTHER last (same order as the API). */
export function sortItems<T extends VehicleListItem>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.name === VEHICLE_OTHER) return b.name === VEHICLE_OTHER ? 0 : 1;
    if (b.name === VEHICLE_OTHER) return -1;
    return a.name.localeCompare(b.name);
  });
}
