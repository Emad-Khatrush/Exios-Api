const { v4: uuidv4 } = require('uuid');

// The uploaded files of a request saved to storage, as attachment records. Each link is returned
// only once its file is fully stored (saveToGoogleCloud): uploadToGoogleCloud hands its link back
// before the save ends, so a new receipt showed as a broken image until the page was reloaded
// (owner 2026-11-29). A failed save throws, so no record points at a file that is not there.
async function storeFiles(files, folder = 'exios-admin-accounting') {
  // Loaded here: the storage client reads its credentials when required
  const { saveToGoogleCloud } = require('../../utils/googleClould');
  const stored = [];
  for (const file of files || []) {
    const { publicUrl } = await saveToGoogleCloud(file, folder);
    stored.push({ path: publicUrl, filename: uuidv4(), folder: `/${folder}`, bytes: file.size, fileType: file.mimetype });
  }
  return stored;
}

module.exports = { storeFiles };
