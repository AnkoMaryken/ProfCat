import { common, Want } from '@kit.AbilityKit';

export class ShellService {
  static async openExternal(context: common.UIAbilityContext, url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) throw new Error('只允许打开 http/https 链接');
    const want: Want = {
      action: 'ohos.want.action.viewData',
      uri: url
    };
    await context.startAbility(want);
  }
}
