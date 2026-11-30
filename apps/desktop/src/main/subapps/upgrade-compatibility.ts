import type { SubappPackageManifest } from "@pi/shared-types"

import { SubappPackageError } from "./package-store.ts"

/** package 升级前的静态兼容性门；真实 upgrade 编排必须在调用 InstallationStore.beginUpgrade 前通过它。 */
export const assertSubappUpgradeCompatibility = (input: { current: SubappPackageManifest; next: SubappPackageManifest; hostVersion: string; currentStorageSchemaVersion: number }): void => {
  if (input.current.packageId !== input.next.packageId) throw new SubappPackageError("升级 packageId 必须保持不变。")
  if (input.next.apiVersion !== input.current.apiVersion) throw new SubappPackageError("Subapp API major 版本不兼容，拒绝升级。")
  if (input.next.minimumHostVersion !== undefined && compareSemver(input.hostVersion, input.next.minimumHostVersion) < 0) throw new SubappPackageError("当前 Host 不满足升级 package 的最低版本。")
  const nextSchema = input.next.storageSchemaVersion ?? input.currentStorageSchemaVersion
  if (nextSchema < input.currentStorageSchemaVersion) throw new SubappPackageError("升级 package 声明的 storage schema 不能低于当前 installation schema。")
}

const compareSemver = (left: string, right: string): number => {
  const parse = (value: string): readonly number[] => value.split("-")[0]!.split(".").map(Number)
  const [a, b] = [parse(left), parse(right)]
  for (let index = 0; index < 3; index += 1) { const delta = (a[index] ?? 0) - (b[index] ?? 0); if (delta !== 0) return delta }
  return 0
}
