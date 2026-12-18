// Writes <game folder>/listing.json for the dev player's listingjson loader, so a game folder served by
// any static file server can be played with ?loader=listingjson&source=<base URL>/listing.json. See scripts/README.md.
import * as fs from 'fs'
import * as path from 'path'
import { buildListing } from './sweep/server'

const [root, baseUrl = 'http://localhost:8080'] = process.argv.slice(2)
if (!root) {
    console.error('Usage: yarn generate-listing <game folder> [base URL, default http://localhost:8080]')
    process.exit(2)
}

const listing = buildListing(root, baseUrl.replace(/\/+$/, ''))
delete listing['listing.json']
fs.writeFileSync(path.join(root, 'listing.json'), JSON.stringify(listing))
console.log(`Wrote ${Object.keys(listing).length} entries to ${path.join(root, 'listing.json')}`)
