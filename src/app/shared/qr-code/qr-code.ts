import { Component, computed, input } from '@angular/core';
import { QrSvgRender, buildQrSvgRender } from '../../core/sync/qr-code';

@Component({
  selector: 'app-qr-code',
  styleUrl: './qr-code.css',
  templateUrl: './qr-code.html',
})
export class QrCode {
  readonly value = input.required<string>();
  readonly label = input<string>('QR code');

  protected readonly render = computed<QrSvgRender | null>(() => {
    const text = this.value().trim();
    if (!text) {
      return null;
    }
    try {
      return buildQrSvgRender(text);
    } catch {
      return null;
    }
  });

  protected readonly logoPercent = computed(() => {
    const qr = this.render();
    if (!qr || qr.cutoutSize <= 0) {
      return 0;
    }
    return (qr.cutoutSize / qr.viewBoxSize) * 100;
  });
}
