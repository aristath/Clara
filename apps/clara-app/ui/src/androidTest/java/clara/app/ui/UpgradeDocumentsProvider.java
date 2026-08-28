package clara.app.ui;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.provider.DocumentsContract;

import java.io.FileNotFoundException;

/**
 * External test authority used only to prove that a persisted tree grant
 * survives literal replacement of the Clara APK. Real DocumentsProvider
 * behavior is covered by the system module's provider fixture.
 */
public final class UpgradeDocumentsProvider extends ContentProvider {
    public static final String ROOT_ID = "upgrade-root";
    private static final String[] DOCUMENT_PROJECTION = {
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_FLAGS,
        DocumentsContract.Document.COLUMN_SIZE,
        DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    };

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(
            Uri uri,
            String[] projection,
            String selection,
            String[] selectionArgs,
            String sortOrder) {
        final String documentId;
        try {
            documentId = DocumentsContract.getDocumentId(uri);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Unexpected upgrade-fixture URI", error);
        }
        if (!ROOT_ID.equals(documentId)) {
            throw new IllegalArgumentException(new FileNotFoundException(documentId));
        }
        String[] columns = projection == null ? DOCUMENT_PROJECTION : projection;
        MatrixCursor cursor = new MatrixCursor(columns);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String column : columns) {
            switch (column) {
                case DocumentsContract.Document.COLUMN_DOCUMENT_ID:
                    row.add(ROOT_ID);
                    break;
                case DocumentsContract.Document.COLUMN_DISPLAY_NAME:
                    row.add("Upgrade folder");
                    break;
                case DocumentsContract.Document.COLUMN_MIME_TYPE:
                    row.add(DocumentsContract.Document.MIME_TYPE_DIR);
                    break;
                case DocumentsContract.Document.COLUMN_FLAGS:
                    row.add(
                            DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE
                                    | DocumentsContract.Document.FLAG_SUPPORTS_RENAME);
                    break;
                case DocumentsContract.Document.COLUMN_LAST_MODIFIED:
                    row.add(1L);
                    break;
                default:
                    row.add(null);
            }
        }
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return DocumentsContract.Document.MIME_TYPE_DIR;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
