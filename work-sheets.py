"""Write simple Excel tables and extract visible cell text. Uses only the Python standard library."""
import csv
import io
import posixpath
import re
import sys
import zipfile
from xml.etree import ElementTree
from xml.etree.ElementTree import Element, SubElement, tostring

main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
relationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
package_rels = 'http://schemas.openxmlformats.org/package/2006/relationships'
content_types = 'http://schemas.openxmlformats.org/package/2006/content-types'

def column_label(n):
    result = ''
    while n:
        n, digit = divmod(n-1, 26)
        result = chr(65 + digit) + result
    return result

def rel(target, kind):
    root = Element('Relationships', xmlns=package_rels)
    SubElement(root, 'Relationship', Id='rId1', Type=relationships+'/'+kind, Target=target)
    return root

def write_workbook(path):
    raw = sys.stdin.buffer.read().decode('utf-8-sig')
    first = raw.partition('\n')[0]
    rows = csv.reader(io.StringIO(raw, newline=''), delimiter='\t' if '\t' in first else ',', strict=True)
    sheet = Element('worksheet', xmlns=main)
    data = SubElement(sheet, 'sheetData')
    for number, values in enumerate(rows, 1):
        if number > 1048576 or len(values) > 16384:
            raise ValueError('Excel worksheet size exceeded')
        row = SubElement(data, 'row', r=str(number))
        for index, value in enumerate(values, 1):
            if not value:
                continue
            if len(value.encode('utf-16-le')) > 32767 * 2 or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', value):
                raise ValueError('invalid cell')
            cell = SubElement(row, 'c', r=column_label(index)+str(number))
            if re.fullmatch(r'-?(0|[1-9]\d*)(\.\d+)?', value) and len(value.replace('-','').replace('.','')) <= 15:
                SubElement(cell, 'v').text = value
            else:
                cell.set('t', 'inlineStr')
                txt = SubElement(SubElement(cell, 'is'), 't', {'xml:space':'preserve'})
                txt.text = value
    book = Element('workbook', {'xmlns': main, 'xmlns:r':relationships})
    SubElement(SubElement(book,'sheets'), 'sheet', {'name':'Sheet1','sheetId':'1','r:id':'rId1'})
    types = Element('Types', xmlns=content_types)
    SubElement(types,'Default',Extension='rels',ContentType='application/vnd.openxmlformats-package.relationships+xml')
    SubElement(types,'Default',Extension='xml',ContentType='application/xml')
    SubElement(types,'Override',PartName='/xl/workbook.xml',ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml')
    SubElement(types,'Override',PartName='/xl/worksheets/sheet1.xml',ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml')
    with zipfile.ZipFile(path, 'x', compression=zipfile.ZIP_DEFLATED) as archive:
        for path, root in [('[Content_Types].xml',types),('_rels/.rels',rel('xl/workbook.xml','officeDocument')),
                           ('xl/workbook.xml',book),('xl/_rels/workbook.xml.rels',rel('worksheets/sheet1.xml','worksheet')),
                           ('xl/worksheets/sheet1.xml',sheet)]:
            archive.writestr(path,tostring(root, encoding='utf-8', xml_declaration=True))


def read_xml(archive, path):
    info = archive.getinfo(path)
    if info.file_size > 64 * 1024 * 1024:
        raise ValueError('worksheet too large')
    raw = archive.read(info)
    if b'<!DOCTYPE' in raw.upper():
        raise ValueError('document type unsupported')
    return ElementTree.fromstring(raw)

def joined_text(node):
    return ''.join(part.text or '' for part in node.findall('.//{*}t'))

def read_workbook(path):
    output = []
    length = 0
    with zipfile.ZipFile(path) as archive:
        book = read_xml(archive, 'xl/workbook.xml')
        rels = read_xml(archive, 'xl/_rels/workbook.xml.rels')
        targets = {}
        shared = []
        for rel in rels:
            if rel.get('TargetMode') == 'External':
                continue
            target = rel.get('Target', '')
            name = target[1:] if target.startswith('/') else posixpath.normpath(posixpath.join('xl', target))
            if not name.startswith('xl/'):
                continue
            targets[rel.get('Id')] = name
            if rel.get('Type','').endswith('/sharedStrings'):
                shared = [joined_text(si) for si in read_xml(archive, name)]
        for sheet in book.findall('./{*}sheets/{*}sheet'):
            rid = next((value for key,value in sheet.attrib.items() if key.endswith('}id')), '')
            if rid not in targets:
                continue
            title = sheet.get('name','Sheet')
            output.append('[' + title + ']')
            length += len(title) + 3
            root = read_xml(archive, targets[rid])
            for row in root.findall('.//{*}row'):
                cells = []
                for cell in row.findall('{*}c'):
                    value = cell.findtext('{*}v', default='')
                    formula = cell.findtext('{*}f')
                    kind = cell.get('t','n')
                    if formula:
                        value = '=' + formula + (' (' + value + ')' if value else '')
                    elif kind == 'inlineStr':
                        value = joined_text(cell)
                    elif kind == 's' and value:
                        value = shared[int(value)]
                    if value:
                        coordinate = cell.get('r','')
                        item = coordinate + ' ' + value
                        cells.append(item)
                        length += len(item) + 1
                    if length > 18000:
                        break
                if cells:
                    output.append('\t'.join(cells))
                if length > 18000:
                    return '\n'.join(output)[:18000] + '\n[이후 내용은 생략됨]'
    return '\n'.join(output)

if __name__ == '__main__':
    operation, path = sys.argv[1:]
    if operation == 'write':
        write_workbook(path)
    elif operation == 'read':
        sys.stdout.buffer.write(read_workbook(path).encode('utf-8'))
    else:
        raise ValueError('unknown operation')
