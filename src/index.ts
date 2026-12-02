import source from '../email-triage.toml'
import { createWorker } from './worker'

// Built at startup, so a broken config fails the deploy and the running version stays
export default createWorker(source)
