import { Directive, ElementRef, HostListener, inject } from '@angular/core';
import { NgControl } from '@angular/forms';

/**
 * Same behaviour for plain inputs outside Angular templates (e.g. SweetAlert `html` popups):
 * call it once the input exists, typically in the popup's `didOpen`.
 */
export function makeInputUppercase(input: HTMLInputElement | null): void {
  if (!input) return;
  input.addEventListener('input', () => {
    const upper = input.value.toUpperCase();
    if (upper === input.value) return;
    const { selectionStart, selectionEnd } = input;
    input.value = upper;
    input.setSelectionRange(selectionStart, selectionEnd);
  });
}

/**
 * Turns whatever the user types into capital letters, both on screen and in the bound form value
 * (reactive forms or ngModel). Used for license plates. The caret position is kept while typing.
 *
 * Usage: <input formControlName="licensePlate" appUppercase />
 */
@Directive({
  selector: 'input[appUppercase]',
  standalone: true,
})
export class UppercaseInputDirective {
  private readonly el = inject<ElementRef<HTMLInputElement>>(ElementRef);
  private readonly ngControl = inject(NgControl, { optional: true, self: true });

  @HostListener('input')
  onInput(): void {
    const input = this.el.nativeElement;
    const upper = input.value.toUpperCase();
    if (upper === input.value && this.ngControl?.value === upper) return;

    const { selectionStart, selectionEnd } = input;
    input.value = upper;
    input.setSelectionRange(selectionStart, selectionEnd);
    // Runs before or after the forms value accessor; either way the control ends up uppercase.
    this.ngControl?.control?.setValue(upper);
  }
}
