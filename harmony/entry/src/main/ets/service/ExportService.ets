import { picker, fileIo } from '@kit.CoreFileKit';
import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';

export class ExportService {
  private static async choose(context: common.UIAbilityContext, name: string): Promise<string> {
    const options = new picker.DocumentSaveOptions();
    options.newFileNames = [name];
    const p = new picker.DocumentViewPicker(context);
    const uris = await p.save(options);
    if (!uris || uris.length === 0) throw new Error('已取消保存');
    return uris[0];
  }

  static async saveText(context: common.UIAbilityContext, name: string, content: string): Promise<string> {
    const uri = await ExportService.choose(context, name);
    const file = fileIo.openSync(uri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(file.fd, content);
    } finally {
      fileIo.closeSync(file);
    }
    return uri;
  }

  static async saveBase64(context: common.UIAbilityContext, name: string, dataB64: string): Promise<string> {
    const raw = dataB64.indexOf(',') >= 0 ? dataB64.substring(dataB64.indexOf(',') + 1) : dataB64;
    const bytes = new util.Base64Helper().decodeSync(raw);
    const uri = await ExportService.choose(context, name);
    const file = fileIo.openSync(uri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(file.fd, bytes.buffer);
    } finally {
      fileIo.closeSync(file);
    }
    return uri;
  }
}
