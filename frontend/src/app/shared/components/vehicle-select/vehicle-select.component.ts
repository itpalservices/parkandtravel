import {
  Component,
  ElementRef,
  computed,
  effect,
  forwardRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { NgbDropdown, NgbDropdownModule } from '@ng-bootstrap/ng-bootstrap';
import { Observable } from 'rxjs';
import { VehiclesService } from '../../../core/services/vehicles.service';
import { VEHICLE_OTHER, VehicleListItem, VehicleListKind } from '../../models/vehicle.model';
import {
  filterVehicleItems,
  findExactVehicleItem,
  normalizeVehicleName,
  similarVehicleItems,
} from '../../utils/vehicle-search.util';

const DEFAULT_PLACEHOLDER: Record<VehicleListKind, string> = {
  brand: 'Select brand',
  model: 'Select model',
  color: 'Select color',
};
const LABEL: Record<VehicleListKind, string> = { brand: 'brand', model: 'model', color: 'color' };

/** One row of the open list: an existing entry, or the "+ Add" row. */
type Option = { type: 'item'; item: VehicleListItem; similar: boolean } | { type: 'add'; name: string };

/**
 * Searchable dropdown for a vehicle brand, model or color. The form value is the list entry's id
 * (or null). Use with formControlName / [formControl] like an input:
 *
 *   <app-vehicle-select kind="brand" formControlName="vehicleBrandId" [allowAdd]="true" />
 *   <app-vehicle-select kind="model" formControlName="vehicleModelId" [brandId]="form.value.vehicleBrandId" />
 *
 * - model: disabled until a brand is chosen, lists only that brand's models, clears itself when the
 *   brand changes to one the model does not belong to, and picks OTHER by itself when the brand is OTHER.
 * - allowAdd (signed-in users): a "+ Add" row creates the typed name (stored uppercase) and selects it;
 *   close spellings of existing entries are shown first to avoid duplicates.
 * - includeOther (guests): shows the OTHER entries; otherwise they are hidden (but still shown when selected).
 */
@Component({
  selector: 'app-vehicle-select',
  standalone: true,
  imports: [NgbDropdownModule],
  templateUrl: './vehicle-select.component.html',
  styleUrls: ['./vehicle-select.component.scss'],
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => VehicleSelectComponent), multi: true }],
  host: { '[class.is-invalid]': 'invalid()' },
})
export class VehicleSelectComponent implements ControlValueAccessor {
  private readonly vehicles = inject(VehiclesService);

  readonly kind = input.required<VehicleListKind>();
  /** For kind="model": the chosen brand's id. */
  readonly brandId = input<string | null | undefined>(null);
  readonly allowAdd = input(false);
  readonly includeOther = input(false);
  /** Shows an "×" to clear the choice (for optional fields). */
  readonly clearable = input(true);
  readonly placeholder = input<string | null>(null);
  readonly invalid = input(false);
  /** id for the trigger button, so a <label for="..."> focuses it. */
  readonly inputId = input<string | null>(null);

  private readonly dropdown = viewChild(NgbDropdown);
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly listEl = viewChild<ElementRef<HTMLElement>>('listEl');

  readonly value = signal<string | null>(null);
  private readonly formDisabled = signal(false);
  readonly query = signal('');
  readonly activeIndex = signal(0);
  readonly adding = signal(false);
  readonly addError = signal<string | null>(null);
  readonly loadError = signal(false);
  readonly loaded = computed(() => this.vehicles.lists() !== null);

  private onChange: (value: string | null) => void = () => {};
  onTouched: () => void = () => {};

  readonly brandIsOther = computed(
    () => this.kind() === 'model' && this.vehicles.isOther(this.vehicles.brand(this.brandId())),
  );

  readonly disabled = computed(() => this.formDisabled() || (this.kind() === 'model' && !this.brandId()));

  /** Everything this dropdown can offer (before the search). */
  private readonly allItems = computed<VehicleListItem[]>(() => {
    switch (this.kind()) {
      case 'brand':
        return this.vehicles.brands();
      case 'model':
        return this.vehicles.modelsOf(this.brandId());
      case 'color':
        return this.vehicles.colors();
    }
  });

  /** OTHER is hidden unless includeOther, the brand is OTHER, or it is the current choice. */
  readonly items = computed(() =>
    this.allItems().filter(
      (i) => i.name !== VEHICLE_OTHER || this.includeOther() || this.brandIsOther() || i.id === this.value(),
    ),
  );

  readonly selectedName = computed(() => this.vehicles.nameOf(this.kind(), this.value()));

  readonly shownPlaceholder = computed(() => {
    if (this.kind() === 'model' && !this.brandId()) return 'Select a brand first';
    return this.placeholder() ?? DEFAULT_PLACEHOLDER[this.kind()];
  });

  readonly canAddHere = computed(
    () => this.allowAdd() && !this.brandIsOther() && (this.kind() !== 'model' || !!this.brandId()),
  );

  readonly options = computed<Option[]>(() => {
    const query = this.query();
    const filtered = filterVehicleItems(this.items(), query);
    const similar = similarVehicleItems(this.items(), query, filtered);
    const options: Option[] = [
      ...filtered.map((item): Option => ({ type: 'item', item, similar: false })),
      ...similar.map((item): Option => ({ type: 'item', item, similar: true })),
    ];
    const name = normalizeVehicleName(query);
    if (this.canAddHere() && name && !findExactVehicleItem(this.allItems(), name)) {
      options.push({ type: 'add', name });
    }
    return options;
  });

  readonly hasSimilar = computed(() => this.options().some((o) => o.type === 'item' && o.similar));
  readonly addLabel = computed(() => LABEL[this.kind()]);

  constructor() {
    this.vehicles.ensureLoaded().subscribe({ error: () => this.loadError.set(true) });

    // Keep the model consistent with the brand (only once the lists are loaded).
    effect(() => {
      if (this.kind() !== 'model' || !this.loaded()) return;
      const brandId = this.brandId();
      const current = this.value();
      const models = this.vehicles.modelsOf(brandId);
      let next = current;
      if (!brandId) next = null;
      else if (this.brandIsOther()) next = models.find((m) => m.name === VEHICLE_OTHER)?.id ?? null;
      else if (current && !models.some((m) => m.id === current)) next = null;
      if (next !== current) this.setValue(next);
    });
  }

  // ---- ControlValueAccessor ----
  writeValue(value: string | null): void {
    this.value.set(value || null);
  }
  registerOnChange(fn: (value: string | null) => void): void {
    this.onChange = fn;
  }
  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }
  setDisabledState(isDisabled: boolean): void {
    this.formDisabled.set(isDisabled);
  }

  // ---- UI ----
  onOpenChange(open: boolean): void {
    if (open) {
      this.query.set('');
      this.addError.set(null);
      const selected = this.options().findIndex((o) => o.type === 'item' && o.item.id === this.value());
      this.activeIndex.set(Math.max(selected, 0));
      setTimeout(() => {
        this.searchInput()?.nativeElement.focus();
        this.scrollActiveIntoView();
      });
      if (this.loadError()) this.retryLoad();
    } else {
      this.onTouched();
    }
  }

  onSearch(value: string): void {
    this.query.set(value);
    this.activeIndex.set(0);
    this.addError.set(null);
  }

  onSearchKeydown(event: KeyboardEvent): void {
    const count = this.options().length;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (count) this.activeIndex.set((this.activeIndex() + 1) % count);
      this.scrollActiveIntoView();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (count) this.activeIndex.set((this.activeIndex() - 1 + count) % count);
      this.scrollActiveIntoView();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const option = this.options()[this.activeIndex()];
      if (option) this.choose(option);
    } else if (event.key === 'Tab') {
      this.dropdown()?.close();
    }
  }

  choose(option: Option): void {
    if (option.type === 'item') {
      this.setValue(option.item.id);
      this.dropdown()?.close();
    } else {
      this.add(option.name);
    }
  }

  clear(event: Event): void {
    event.stopPropagation();
    event.preventDefault();
    if (this.disabled()) return;
    this.setValue(null);
    this.onTouched();
  }

  isOptionSelected(option: Option): boolean {
    return option.type === 'item' && option.item.id === this.value();
  }

  retryLoad(): void {
    this.loadError.set(false);
    this.vehicles.ensureLoaded().subscribe({ error: () => this.loadError.set(true) });
  }

  private add(name: string): void {
    if (this.adding()) return;
    let request: Observable<VehicleListItem>;
    if (this.kind() === 'brand') request = this.vehicles.addBrand(name);
    else if (this.kind() === 'color') request = this.vehicles.addColor(name);
    else request = this.vehicles.addModel(this.brandId()!, name);

    this.adding.set(true);
    this.addError.set(null);
    request.subscribe({
      next: (item) => {
        this.adding.set(false);
        this.setValue(item.id);
        this.dropdown()?.close();
      },
      error: (err) => {
        this.adding.set(false);
        this.addError.set(err?.error?.error || `Could not add the ${this.addLabel()}. Please try again.`);
      },
    });
  }

  private setValue(value: string | null): void {
    if (value === this.value()) return;
    this.value.set(value);
    this.onChange(value);
  }

  private scrollActiveIntoView(): void {
    setTimeout(() => {
      const el = this.listEl()?.nativeElement.querySelector<HTMLElement>(`[data-index="${this.activeIndex()}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }
}
