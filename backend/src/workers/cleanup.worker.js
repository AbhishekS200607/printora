import { repo } from '../repositories/store.repository.js';
import { storageService } from '../services/storage.service.js';

export async function runCleanupPass() {
  const nowIso = new Date().toISOString();
  const expiredFiles = await repo.listExpiredPrintFiles(nowIso);
  let deletedCount = 0;

  for (const file of expiredFiles) {
    try {
      await storageService.deleteTempPdf(file.storage_path);
      await repo.updatePrintFile(file.id, {
        status: 'DELETED',
        deleted_at: new Date().toISOString()
      });
      deletedCount++;
    } catch {
      await repo.updatePrintFile(file.id, { status: 'DELETE_FAILED' });
    }
  }
  return { scanned: expiredFiles.length, deletedCount };
}
